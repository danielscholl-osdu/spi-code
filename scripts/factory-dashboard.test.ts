// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { request } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  type Model,
  modelsOf,
  modelTracker,
  report,
  reviewOf,
  vendorOf,
} from "./factory-dashboard/model.js";
import { parseExport, parseReady, type Run, readTracker } from "./factory-dashboard/read.js";
import { serve } from "./factory-dashboard/serve.js";

// Written by bd 1.4.0 from a made-up tracker, with the times moved onto fixed dates.
const recorded = (name: string) =>
  readFileSync(new URL(`fixtures/factory-dashboard/${name}`, import.meta.url), "utf8");
const exported = recorded("export.jsonl");
const readyList = recorded("ready.json");
const readAt = "2026-12-20T15:00:00Z";
const tracker = (at = readAt) => ({
  readAt: at,
  issues: parseExport(exported),
  ready: parseReady(readyList),
});
const model = modelTracker(tracker());

describe("modelTracker", () => {
  it("places every bead from what bd recorded, and leaves out the merge slot", () => {
    const states = Object.fromEntries(
      Object.values(model.beads).map((bead) => [bead.id, bead.state]),
    );
    expect(states).toEqual({
      "demo-cor.1": "landed",
      "demo-cor.1.1": "landed",
      "demo-cor.2": "landed",
      "demo-cor.3": "flight",
      "demo-cor.4": "you",
      "demo-cor.5": "waiting",
      "demo-cor.6": "held",
      "demo-lst.1": "landed",
      "demo-shr.1": "plan",
      "demo-clk": "landed",
      "demo-fmt": "you",
      "demo-idx": "closed",
      "demo-odd": "ready",
    });
  });

  it("never calls a bead ready that bd ready does not list", () => {
    const quieter = modelTracker({ ...tracker(), ready: [] });
    expect(quieter.beads["demo-odd"]?.state).toBe("unlisted");
    expect(quieter.insights.backlog.ready).toBe(0);
  });

  it("keeps a bead waiting on a blocker the read does not hold, and says so", () => {
    const issues = parseExport(exported).filter((issue) => issue.id !== "demo-cor.4");
    const missing = modelTracker({ ...tracker(), issues, ready: ["demo-cor.5"] });
    expect(missing.beads["demo-cor.5"]?.state).toBe("waiting");
    expect(missing.records).toContainEqual({
      id: "demo-cor.5",
      note: "Waits on demo-cor.4, not found",
    });
  });

  it("finds the epic through a parent that is a bead", () => {
    expect(model.beads["demo-cor.1.1"]?.epic).toBe("demo-cor");
    expect(model.epics.find((epic) => epic.id === "demo-cor")).toMatchObject({
      code: "M1",
      state: "building",
      counts: { landed: 3, flight: 1, you: 1, waiting: 1, held: 1 },
    });
  });

  it("says an epic is unplanned, or has only closed beads, from its label and its beads", () => {
    const states = Object.fromEntries(model.epics.map((epic) => [epic.id, epic.state]));
    expect(states).toEqual({
      "demo-cor": "building",
      "demo-lst": "allclosed",
      "demo-shr": "unplanned",
    });
  });

  it("puts the ask that holds up work first", () => {
    expect(model.needsYou).toEqual(["demo-cor.4", "demo-fmt"]);
    expect(model.beads["demo-cor.4"]?.holds).toEqual(["demo-cor.5"]);
  });

  it("names on each epic the asks that hold it up, wherever the ask sits", () => {
    const heldBy = (from: Model) =>
      Object.fromEntries(from.epics.map((epic) => [epic.id, epic.heldBy]));
    expect(heldBy(model)).toEqual({ "demo-cor": ["demo-cor.4"], "demo-lst": [], "demo-shr": [] });
    const blocks = (id: string) => [{ type: "blocks", depends_on_id: id }];
    const crossing = modelTracker({
      ...tracker(),
      issues: parseExport(exported).map((issue) =>
        issue.id === "demo-shr"
          ? { ...issue, dependencies: blocks("demo-fmt") }
          : issue.id === "demo-cor.6"
            ? { ...issue, dependencies: [...(issue.dependencies ?? []), ...blocks("demo-fmt")] }
            : issue,
      ),
    });
    expect(crossing.beads["demo-fmt"]).toMatchObject({ epic: null, holdsEpics: ["demo-shr"] });
    expect(heldBy(crossing)).toEqual({
      "demo-cor": ["demo-fmt", "demo-cor.4"],
      "demo-lst": [],
      "demo-shr": ["demo-fmt"],
    });
    const unheld = modelTracker({
      ...tracker(),
      issues: parseExport(exported).map((issue) =>
        issue.id === "demo-cor.5"
          ? {
              ...issue,
              dependencies: (issue.dependencies ?? []).filter((link) => link.type !== "blocks"),
            }
          : issue,
      ),
    });
    expect(unheld.beads["demo-cor.4"]?.holds).toEqual([]);
    expect(heldBy(unheld)["demo-cor"]).toEqual([]);
  });

  it("counts an epic's landings in the last seven days by each bead's close time", () => {
    const week = (from: Model) =>
      Object.fromEntries(from.epics.map((epic) => [epic.id, epic.landedThisWeek]));
    expect(week(model)).toEqual({ "demo-cor": 1, "demo-lst": 1, "demo-shr": 0 });
    // demo-cor.1 closed late on Dec 10: a day bucket starting at midnight would drop it.
    const closed = Date.parse(model.beads["demo-cor.1"]?.closed ?? "");
    const edge = modelTracker(tracker(new Date(closed + 7 * 864e5 - 6e4).toISOString()));
    expect(new Date(closed).getUTCHours()).toBeGreaterThan(0);
    expect(week(edge)["demo-cor"]).toBe(2);
  });

  it("dates an epic's last activity from when it and its beads were created", () => {
    const fresh = "2026-12-20T14:00:00.000Z";
    const issues = parseExport(exported).map((issue) =>
      issue.id === "demo-shr" ? { ...issue, created_at: fresh } : issue,
    );
    const epic = modelTracker({ ...tracker(), issues }).epics.find((one) => one.id === "demo-shr");
    expect(epic?.lastEvent).toBe(fresh);
    expect(epic?.moving).toBe(true);
  });

  it("calls a claim quiet only once a day has passed since its last event", () => {
    expect(model.beads["demo-cor.3"]).toMatchObject({ stage: "review", quiet: false });
    const later = modelTracker(tracker("2026-12-21T13:00:01Z"));
    expect(later.beads["demo-cor.3"]?.quiet).toBe(true);
  });

  it("shows a claimed ask as in flight", () => {
    const issues = parseExport(exported).map((issue) =>
      issue.id === "demo-fmt" ? { ...issue, status: "in_progress" } : issue,
    );
    const claimed = modelTracker({ ...tracker(), issues });
    expect(claimed.flight).toContain("demo-fmt");
    expect(claimed.needsYou).not.toContain("demo-fmt");
  });

  it("keeps every relationship bd recorded, from both ends", () => {
    const link = (type: string) => [{ type, depends_on_id: "demo-odd" }];
    const { beads } = modelTracker({
      ...tracker(),
      issues: parseExport(exported).map((issue) =>
        issue.id === "demo-idx"
          ? { ...issue, dependencies: link("supersedes") }
          : issue.id === "demo-fmt"
            ? { ...issue, dependencies: link("related") }
            : issue,
      ),
    });
    expect(beads["demo-idx"]?.links).toEqual([{ title: "Replaced by", ids: ["demo-odd"] }]);
    expect(beads["demo-odd"]?.links).toEqual(
      expect.arrayContaining([
        { title: "Replaces", ids: ["demo-idx"] },
        { title: "Related", ids: ["demo-fmt"] },
      ]),
    );
    expect(beads["demo-cor.1.1"]?.links).toContainEqual({ title: "Part of", ids: ["demo-cor.1"] });
    expect(beads["demo-cor.1"]?.links).toContainEqual({
      title: "Its own beads",
      ids: ["demo-cor.1.1"],
    });
  });

  it("carries an epic's labels, so Find can match them", () => {
    expect(model.epics.find((epic) => epic.id === "demo-cor")?.labels).toContain(
      "breakdown:approved",
    );
  });

  it("counts from the week the first bead opened, on the boundary too", () => {
    const one = modelTracker({ readAt, issues: [{ id: "demo-1", created_at: readAt }], ready: [] });
    expect(one.insights.weeks.map((week) => week.opened)).toEqual([...Array(7).fill(null), 1]);
  });

  it("counts broken main only while its bead is open", () => {
    expect(model.mainBroken).toEqual([]);
    const issues = parseExport(exported).map((issue) =>
      issue.id === "demo-clk" ? { ...issue, status: "open" } : issue,
    );
    expect(modelTracker({ ...tracker(), issues }).mainBroken).toEqual(["demo-clk"]);
  });

  it("measures only what the record supports", () => {
    expect(model.insights.all).toEqual({
      landed: 5,
      medianHours: 3,
      timed: 4,
      sentBack: 1,
      reviewsRead: 2,
      sentBackShare: 0.5,
    });
    const weeks = model.insights.weeks;
    expect(weeks.map((week) => week.landed)).toEqual([null, null, null, null, null, 0, 2, 3]);
    expect(weeks.at(-3)).toMatchObject({ medianHours: null, sentBackShare: null, opened: 1 });
    expect(weeks.at(-1)).toMatchObject({ opened: 2, foundWhileWorking: 1, closed: 3 });
    const old = modelTracker(tracker("2027-06-01T00:00:00Z")).insights.weeks.at(-1);
    expect(old).toMatchObject({ landed: 0, medianHours: null, sentBackShare: null });
  });

  it("credits each model with what it built and each council seat with its review", () => {
    const opus = model.insights.models.find((row) => row.id === "claude-opus-5-5");
    expect(opus).toMatchObject({ vendor: "Anthropic", landed: 2, reviewed: 3 });
  });

  it("lists the gaps in the record", () => {
    expect(model.records).toEqual([
      { id: "demo-lst", note: "Every bead is closed, the epic is open" },
      { id: "demo-lst.1", note: "Builder and reviewer are the same vendor" },
    ]);
  });

  it("reads a tracker of bare beads without claiming anything", () => {
    const bare = modelTracker({ readAt, issues: [{ id: "demo-1" }], ready: [] });
    expect(bare.beads["demo-1"]).toMatchObject({ title: "demo-1", state: "unlisted" });
    expect(bare.insights.all.sentBackShare).toBeNull();
    expect(bare.insights.backlog.medianAgeDays).toBeNull();
    expect(bare.insights.mainBreaks).toEqual({ times: 0, last: null, medianHoursToFix: null });
  });

  it("carries no email address to the page or the report", () => {
    expect(exported).toContain("demo@example.invalid");
    expect(JSON.stringify([model, report(model)])).not.toContain("@");
  });
});

describe("reviewOf", () => {
  const review = (...openings: string[]) =>
    reviewOf({ id: "demo-1", comments: openings.map((text) => ({ text })) }, true);

  it.each([
    "Seat 1 of 2 at 1234567 (Claude Fable 5.2): NO PASS on one blocker.",
    "Review (Codex gpt-6.2-sol, high) at 1234567: FAIL. CI green.",
    "Review REWORK, gpt-6.1-sol, round 1.",
    "Review requests changes, gpt-6.1-sol (openai), round 1",
    "Review blocked, GPT-6.2 Sol (openai), round 1",
    "Codex GPT-6.2 Sol read 1 at 1234567: BLOCK (1): a failing release",
    "Council round 1: Muse CONFIRMED. Fable CONFIRMED-WITH-CHANGES: one should",
    "Review verdict: NOT PASS at 1234567.",
    "Review not passed, gpt-6.2-sol, round 1.",
    "Review changes-requested, claude-fable-5-2, round 1. 1 blocker.",
    "Review (GPT-6.2 Sol) on 1234567: fix, three blockers",
    "Council pass recorded: original council findings fixed and confirmed by a recheck",
    "Review pass, claude-opus-5-5, round 2 recheck, head 2345678",
    "Review pass, gpt-6.2-sol, round 5. Rounds 1 to 4 failed.",
  ])("reads %j as sent back, whatever passed after it", (opening) => {
    expect(review(opening, "Review pass, round 2: PASS.")).toBe("back");
  });

  it.each([
    "Review pass, gpt-6.1-sol, round 1: no findings.",
    "Review pass, claude-opus-5-5, round 1: each mutation fails its test, then restored.",
    "Review, round 1: no changes requested; approved.",
    "Synthesis: both seats pass with no blocker. No fix round.",
    "Synthesis, 2026-12-01. Claude Opus 5.5: PASS, 3 nits.",
  ])("reads %j as a first pass", (opening) => {
    expect(review(opening)).toBe("first");
  });

  it("counts a fix round only after a review, and a rebase as no fix", () => {
    const pass = "Review pass, gpt-6.2-sol, round 1: no findings.";
    expect(review("Fix round pushed: head 2345678", pass)).toBe("first");
    for (const asked of [
      "Review dispatched at 1234567: one seat, round 1.",
      "Builder handoff: review requested.",
      "Orchestrator: the Opus seat still reviews this.",
    ]) {
      expect(review(asked, "Fix round pushed: head 2345678", pass)).toBe("first");
    }
    expect(review("Review round 1: one finding.", "Fix round pushed: head 2345678", pass)).toBe(
      "back",
    );
    expect(review(pass, "Review pass, gpt-6.2-sol, round 2 (rebase): head 2345678")).toBe("first");
  });

  it("leaves a bead with no readable verdict out", () => {
    expect(review("Builder handoff: ready for review. Quick checks passed.")).toBe("unread");
    expect(review("Builder handoff: review requested, quick checks passed.")).toBe("unread");
    expect(review("Review dispatched at 1234567; the smoke passed.")).toBe("unread");
    expect(review("Ready for review, and the quick checks passed.")).toBe("unread");
    expect(review("From demo-2's review: NO PASS until the label is read.")).toBe("unread");
    expect(review()).toBe("unread");
    expect(review("Dispatched to the builder; it passed the smoke.")).toBe("unread");
    expect(reviewOf({ id: "demo-1", labels: ["review:exempt"] }, true)).toBe("none");
  });
});

it("reads the model ids a bead records", () => {
  expect(modelsOf("council:claude-fable-5-2+copilot-claude-opus-5.5")).toEqual([
    "claude-fable-5-2",
    "claude-opus-5-5",
  ]);
  expect(modelsOf("gpt-6.2-sol")).toEqual(["gpt-6.2-sol"]);
  expect(modelsOf(undefined)).toEqual([]);
  expect(vendorOf("someone-else-1")).toBeNull();
});

describe("readTracker", () => {
  const runner =
    (answers: Record<string, string | Error>, calls: string[][] = []): Run =>
    async (file, args, cwd) => {
      calls.push([cwd, file, ...args]);
      const answer = answers[args.find((arg) => !arg.startsWith("--")) ?? ""];
      if (answer === undefined || answer instanceof Error) throw answer;
      return answer;
    };
  const worktree = "worktree /work/main \0HEAD 1\0\0worktree /work/bead\0HEAD 2\0\0";

  it("reads the main checkout from a worktree, and only ever read-only", async () => {
    const calls: string[][] = [];
    const read = await readTracker(
      "/work/bead",
      runner({ worktree, export: exported, ready: readyList }, calls),
    );
    expect(read.issues).toHaveLength(17);
    const bd = calls.filter((call) => call[1] === "bd");
    expect(bd).toHaveLength(2);
    for (const call of bd) {
      expect(call.slice(0, 4)).toEqual(["/work/main ", "bd", "--readonly", "--sandbox"]);
    }
  });

  it.each([
    ["a failed read", { export: Object.assign(new Error(), { stderr: "database is locked" }) }],
    ["a cut-off export", { export: exported.slice(0, -40) }],
    ["an empty export", { export: "" }],
    ["a row with no id", { export: "{}\n" }],
    ["a status that is not text", { export: '{"id":"demo-1","status":42}' }],
    ["a priority that is not a number", { export: '{"id":"demo-1","priority":"urgent"}' }],
    ["a time that is not a time", { export: '{"id":"demo-1","closed_at":"soon"}' }],
    ["labels that are not a list", { export: '{"id":"demo-1","labels":"human"}' }],
    ["a comment that is not a record", { export: '{"id":"demo-1","comments":["pass"]}' }],
    ["a ready answer that is not a list", { ready: "null" }],
  ])("refuses %s", async (_, wrong) => {
    const answers = { worktree, export: exported, ready: readyList, ...wrong };
    await expect(readTracker("/work/bead", runner(answers))).rejects.toThrow(/^bd /);
  });
});

describe("serve", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(() => close?.());
  const start = async (load: () => Promise<Model>) => {
    const server = await serve(model, load);
    close = server.close;
    return server.url;
  };
  const status = (url: string, headers: Record<string, string>) =>
    new Promise((resolve, reject) => {
      request(url, { headers }, (response) => {
        response.resume();
        resolve(response.statusCode);
      })
        .on("error", reject)
        .end();
    });

  it("answers only its own address, path and origin", async () => {
    const url = await start(async () => model);
    expect(new URL(url).hostname).toBe("127.0.0.1");
    for (const name of ["", "page.css", "page.js", "data.json"]) {
      expect((await fetch(url + name)).status).toBe(200);
    }
    expect((await fetch(new URL("/", url))).status).toBe(404);
    expect((await fetch(new URL("/data.json", url))).status).toBe(404);
    expect((await fetch(`${url}model.ts`)).status).toBe(404);
    expect(await status(url, { host: "factory.example" })).toBe(403);
    expect(await status(url, { origin: "http://factory.example" })).toBe(403);
    expect(await status(url, { origin: "" })).toBe(403);
  });

  it("reads again on refresh, and keeps the last read when that fails", async () => {
    const next = modelTracker(tracker("2026-12-21T15:00:00Z"));
    let load = async () => next;
    const url = await start(() => load());
    const refresh = () => fetch(`${url}refresh`, { method: "POST" });
    expect((await refresh()).status).toBe(200);
    load = async () => {
      throw new Error("bd export: database is locked");
    };
    const failed = await refresh();
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: "bd export: database is locked" });
    const kept = (await (await fetch(`${url}data.json`)).json()) as Model;
    expect(kept.readAt).toBe("2026-12-21T15:00:00Z");
  });
});
