// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type JobSummary,
  type Message,
  PROTOCOL_VERSION,
  type ThreadWireEvent,
  type ViewSnapshot,
} from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFixture } from "../../../../../scripts/watch-generated.mjs";
import { PANES_STORAGE_KEY } from "../../app/pane-layout.js";
import { Shell } from "../../app/Shell.js";
import { watchStore } from "../../store/watch.js";
import { fixtureLoader, hostMessage, installSpi } from "../../test-utils/harness.js";
import { jobsStore, POLL_MS } from "../../threads/jobs-store.js";
import { type ThreadSummary, threadStore } from "../../threads/store.js";
import { type SideTab, sideOf, surfaceStore } from "../../threads/surface-store.js";
import { clockTime } from "../../time.js";
import { changesStore } from "./changes-store.js";
import { publicationStore } from "./publication-store.js";

type HappyWindow = { happyDOM: { setViewport(viewport: { width: number; height: number }): void } };

const fixture = fixtureLoader(readFixture)("snapshot-1106.json");
const cleanups: Array<() => Promise<void>> = [];
const watched = watchStore.getState();
const threads = threadStore.getState();
const changed = changesStore.getState();
const published = publicationStore.getState();
const surfaces = surfaceStore.getState();
const showSide = (tab: SideTab) => surfaceStore.getState().show("t1", tab);
const sideOpen = () => sideOf(surfaceStore.getState(), "t1").open;

function summary(thread: ThreadSummary["thread"]): ThreadSummary {
  return {
    id: "t1",
    thread,
    status: "Open",
    sequence: 1,
    updatedAt: 1,
    activeAt: 1,
    settledAt: null,
    unread: false,
  };
}

async function resizeWindow(width: number) {
  await act(async () => {
    (window as unknown as HappyWindow).happyDOM.setViewport({ width, height: 900 });
    window.dispatchEvent(new Event("resize"));
  });
}

async function mountShell(
  hash: string,
  listed: readonly ThreadSummary[] | null,
  snapshot: ViewSnapshot | null = fixture,
  events?: readonly ThreadWireEvent[],
) {
  window.location.hash = hash;
  watchStore.setState({
    snapshot: snapshot && { cursor: snapshot.cursor, body: snapshot },
    setup: null,
  });
  threadStore.setState({ threads: listed, ...(events ? { events: { t1: events } } : {}) });
  const harness = installSpi();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<Shell />));
  cleanups.push(async () => {
    await act(async () => root.unmount());
    container.remove();
    harness.restore();
  });
  const layout = container.querySelector<HTMLElement>(".shell");
  if (!layout) throw new Error("Missing shell");
  const $ = <T extends Element = HTMLElement>(selector: string) =>
    container.querySelector<T & HTMLElement>(selector);
  return {
    $,
    layout,
    posted: () => harness.spi.postMessage.mock.calls.map(([message]) => message as Message),
    panel: () => $("#app-right-panel"),
    column: () => layout.style.getPropertyValue("--panel-col"),
    toggles: () => [
      ...container.querySelectorAll<HTMLButtonElement>("button[aria-label^='Side panel']"),
    ],
    title: () => $(".centre-title h1")?.textContent,
    body: () => $("#app-right-panel [role=tabpanel]"),
  };
}

const press = (key: string, target: EventTarget = window) =>
  act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        code: `Key${key.toUpperCase()}`,
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        altKey: true,
      }),
    );
  });

async function pointer(target: HTMLElement, type: string, clientX: number) {
  await act(async () => {
    target.dispatchEvent(
      new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX }),
    );
  });
}

async function drag(target: HTMLElement | null, from: number, to: number) {
  if (!target) throw new Error("Missing separator");
  await pointer(target, "pointerdown", from);
  await pointer(target, "pointermove", to);
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(resolve));
  });
  await pointer(target, "pointerup", to);
}

const saved = () => JSON.parse(localStorage.getItem(PANES_STORAGE_KEY) ?? "null");
const PARTITION = summary({ scope: "partition", title: "Fix the blob retry test" });

beforeEach(async () => {
  localStorage.removeItem(PANES_STORAGE_KEY);
  await resizeWindow(1440);
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  watchStore.setState(watched, true);
  threadStore.setState(threads, true);
  changesStore.setState(changed, true);
  publicationStore.setState(published, true);
  surfaceStore.setState(surfaces, true);
  // Forgets the lists, the logs and any read still in flight.
  jobsStore.getState().receive(
    hostMessage({
      version: PROTOCOL_VERSION,
      id: "gone",
      kind: "response",
      type: "error",
      payload: { code: "host_unavailable", message: "Gone." },
    }),
  );
  window.location.hash = "";
});

describe("a thread's side panel", () => {
  it.each(["#today", "#service/partition", "#thread/new"])(
    "is absent with no toggle and no shortcut on %s",
    async (hash) => {
      showSide("sources");
      const shell = await mountShell(hash, [PARTITION]);
      await press("b");
      expect(shell.panel()).toBeNull();
      expect(shell.toggles()).toEqual([]);
      expect(shell.column()).toBe("0px");
      expect(sideOpen()).toBe(true);
    },
  );

  it("opens beside the conversation from the header or its shortcut, and closes back to it", async () => {
    const shell = await mountShell("#thread/t1", [PARTITION]);
    expect(shell.panel()).toBeNull();
    const [toggle] = shell.toggles();
    toggle?.focus();
    await act(async () => toggle?.click());
    expect(shell.panel()?.hasAttribute("data-sheet")).toBe(false);
    expect(shell.layout.dataset.rightPresentation).toBe("inline");
    expect(shell.column()).toBe("400px");
    expect(shell.$("#app-right-panel [aria-selected=true]")?.textContent).toBe("Sources");
    await act(async () => shell.$("[aria-label='Close Sources']")?.click());
    expect(shell.panel()).toBeNull();
    await press("b");
    expect(shell.panel()).not.toBeNull();
    await press("b");
    expect(shell.panel()).toBeNull();
  });

  it("resizes within the width budget, the conversation keeping 480 px, and widens to it", async () => {
    showSide("sources");
    const shell = await mountShell("#thread/t1", [PARTITION]);
    const edge = () => shell.$('[role="separator"][aria-label="Resize side panel"]');
    expect(edge()?.getAttribute("aria-controls")).toBe("app-right-panel");
    expect(edge()?.getAttribute("aria-valuemax")).toBe("728");
    await drag(edge(), 1040, 1000);
    expect(saved().widths.rightPanel).toBe(440);
    expect(shell.column()).toBe("440px");
    await act(async () => shell.$("[aria-label='Widen the side panel']")?.click());
    expect(shell.column()).toBe("728px");
    await act(async () => shell.$("[aria-label='Restore the side panel']")?.click());
    expect(shell.column()).toBe("440px");
    await resizeWindow(1100);
    expect(shell.column()).toBe("388px");
    expect(saved().widths.rightPanel).toBe(440);
  });

  it("becomes a sheet over the window under the narrow width", async () => {
    await resizeWindow(900);
    const shell = await mountShell("#thread/t1", [PARTITION]);
    await act(async () => shell.toggles()[0]?.click());
    expect(shell.layout.dataset.rightPresentation).toBe("sheet");
    expect(shell.panel()?.hasAttribute("data-sheet")).toBe(true);
    expect(shell.column()).toBe("0px");
    expect(shell.layout.style.getPropertyValue("--right-panel-width")).toBe("400px");
    expect(shell.$('[role="separator"][aria-label="Resize side panel"]')).toBeNull();
    expect(document.activeElement?.closest("#app-right-panel")).not.toBeNull();
    await act(async () => shell.$(".context-backdrop")?.click());
    expect(shell.panel()).toBeNull();
    await resizeWindow(1440);
    await act(async () => shell.toggles()[0]?.click());
    expect(shell.layout.dataset.rightPresentation).toBe("inline");
    await resizeWindow(900);
    expect(shell.panel()?.hasAttribute("data-sheet")).toBe(true);
  });

  it.each([
    ["folds from inline at 1440 into a sheet at 900", 1440, "fold"],
    ["is dismissed by Escape from the reply box after a fold", 1440, "escape"],
    ["is dismissed by Escape from a centre control when opened at 900", 900, "escape"],
  ] as const)("as a sheet, %s", async (_, width, step) => {
    await resizeWindow(width);
    const shell = await mountShell("#thread/t1", [PARTITION]);
    await act(async () => shell.toggles()[0]?.click());
    const reply = shell.$<HTMLTextAreaElement>("textarea[aria-label='Message Copilot']");
    if (!reply) throw new Error("Missing reply box");
    reply.focus();
    if (width !== 900) await resizeWindow(900);
    expect(shell.panel()?.hasAttribute("data-sheet")).toBe(true);
    if (step === "fold") {
      expect(document.activeElement).toBe(shell.$("#app-right-panel [aria-selected=true]"));
      return;
    }
    reply.focus();
    const pressEscape = () =>
      act(async () => {
        reply.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
    const handled = (event: Event) => event.preventDefault();
    reply.addEventListener("keydown", handled);
    await pressEscape();
    reply.removeEventListener("keydown", handled);
    expect(shell.panel()).not.toBeNull();
    await pressEscape();
    expect(shell.panel()).toBeNull();
    expect(document.activeElement).toBe(shell.toggles()[0]);
  });
});

describe("a job's log and checks tabs", () => {
  const startedAt = Date.parse("2026-11-06T15:04:00Z");
  const run = { threadId: "t1", argv: ["test", "legal"], elapsedMs: 1 };
  const older: JobSummary = {
    ...run,
    jobId: "old",
    startedAt,
    state: "ended",
    endedAt: startedAt + 240_000,
    outcome: "succeeded",
    exitCode: 0,
    ending: "exited",
  };
  const newer: JobSummary = {
    ...run,
    jobId: "new",
    startedAt: startedAt + 660_000,
    state: "running",
  };

  async function mountJobs(jobs: readonly JobSummary[] = [older, newer]) {
    const shell = await mountShell("#thread/t1", [PARTITION]);
    const answer = (request: Message, type: string, payload: unknown) =>
      act(async () =>
        jobsStore.getState().receive(
          hostMessage({
            version: PROTOCOL_VERSION,
            id: request.id,
            kind: "response",
            type,
            payload,
          }),
        ),
      );
    const answered = new Set<string>();
    /** Answers every list and log read until the window asks for nothing more. */
    const serve = async (log: (jobId: string, stream: string) => object) => {
      for (;;) {
        const next = shell
          .posted()
          .find(
            ({ id, type }) =>
              (type === "thread.jobs" || type === "thread.job.log") && !answered.has(id),
          );
        if (!next) return;
        answered.add(next.id);
        if (next.type === "thread.jobs")
          await answer(next, "thread.jobs.result", { threadId: "t1", jobs });
        else if (next.type === "thread.job.log") {
          const { jobId, stream } = next.payload;
          await answer(next, "thread.job.log.result", {
            threadId: "t1",
            jobId,
            stream,
            nextOffset: 0,
            eof: true,
            ...log(jobId, stream),
          });
        }
      }
    };
    const tab = (id: string) => shell.$(`[role=tab][data-tab="log:${id}"]`);
    const show = (id: string) => act(async () => showSide(`log:${id}`));
    return { ...shell, serve, tab, show, head: () => shell.$(".job-tab > header") };
  }

  it("draws two runs of one command apart, each with its own Stop, and closing keeps the focus", async () => {
    const shell = await mountJobs();
    await shell.show("old");
    await shell.show("new");
    const lines = (jobId: string, stream: string) => ({
      text: stream === "stdout" ? `${jobId} line\n` : "",
    });
    await shell.serve(lines);
    const names = ["old", "new"].map((id) => shell.tab(id)?.getAttribute("aria-label"));
    expect(names).toEqual([
      `spi test legal · ${clockTime(startedAt)}`,
      `spi test legal · ${clockTime(startedAt + 660_000)} · running`,
    ]);
    expect(shell.body()?.textContent).toContain("new line");
    expect(shell.body()?.textContent).not.toContain("old line");

    await act(async () => shell.tab("old")?.click());
    await shell.serve(lines);
    expect(shell.body()?.textContent).toContain("old line");
    expect(shell.body()?.textContent).toContain("End of log");
    expect(shell.head()?.querySelector("button")).toBeNull();

    await act(async () => shell.tab("new")?.click());
    const stop = shell.head()?.querySelector("button");
    expect(stop?.textContent).toBe("Stop");
    stop?.focus();
    await act(async () => stop?.click());
    const stops = () => shell.posted().filter(({ type }) => type === "thread.job.stop");
    expect(stops().map(({ payload }) => payload)).toEqual([{ threadId: "t1", jobId: "new" }]);
    expect(document.activeElement).toBe(shell.tab("new"));

    const close = shell.$("[aria-label^='Close spi test legal']");
    close?.focus();
    await act(async () => close?.click());
    expect(shell.tab("new")).toBeNull();
    expect(document.activeElement).toBe(shell.tab("old"));
    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(shell.panel()).toBeNull();
    expect(stops()).toHaveLength(1);
  });

  it("says an ended command's log was not kept, never that it is empty or loading", async () => {
    const shell = await mountJobs();
    await shell.show("old");
    await shell.serve(() => ({ text: "", available: false }));
    expect(shell.body()?.querySelector(".job-tab-end p")?.textContent).toBe("Output not kept");
    expect(shell.body()?.textContent).not.toMatch(/End of log|No output|Reading/u);
    await act(async () => showSide("log:missing"));
    await shell.serve(() => ({ text: "" }));
    expect(shell.body()?.textContent).toContain("not in the thread's list");
  });

  it("says a log was not kept when the host drops it between two pages", async () => {
    const shell = await mountJobs();
    await shell.show("old");
    let pages = 0;
    await shell.serve((_, stream) =>
      stream === "stdout" && !pages++
        ? { text: "first page\n", nextOffset: 11, eof: false }
        : { text: "", nextOffset: 11, available: false },
    );
    expect(pages).toBe(2);
    expect(shell.body()?.querySelector(".job-tab-end p")?.textContent).toBe("Output not kept");
    expect(shell.body()?.textContent).not.toContain("first page");
  });

  it.each([
    ["stderr", "Errors", "running line\n"],
    ["stdout", "Output", ""],
  ])(
    "says a running job's %s is not available, and follows again once it is",
    async (missing, label, text) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const shell = await mountJobs();
        await shell.show("new");
        const other = (stream: string) => ({ text: stream === missing ? "" : text });
        await shell.serve((_, stream) =>
          stream === missing ? { text: "", available: false } : other(stream),
        );
        const says = () => shell.body()?.textContent;
        const unavailable = `Log not available for ${label}`;
        expect(says()).toContain(unavailable);
        expect(says()).not.toMatch(/Following the newest line|No output yet/u);

        await act(async () => vi.advanceTimersByTime(POLL_MS));
        expect(says()).toContain(unavailable);
        await shell.serve((_, stream) => ({ text: stream === missing ? "back again\n" : "" }));
        expect(says()).toContain("back again");
        expect(says()).toContain("Following the newest line");
        expect(says()).not.toContain("not available");
      } finally {
        vi.useRealTimers();
      }
    },
  );

  const head = "a".repeat(40);
  const reason = "The checks were not read. GitHub did not answer.";
  const wait: JobSummary = {
    ...older,
    jobId: "wait",
    kind: "wait",
    wait: { forge: "github", repository: "azure/osdu-spi-legal", number: 132, head },
    outcome: "failed",
    exitCode: null,
    ending: "not_read",
    reason,
  };
  const passed = { name: "CodeQL", group: "passed" as const, link: null };
  it.each<[string, Partial<Extract<JobSummary, { state: "ended" }>>, string | null, string]>([
    ["not_read with no read", {}, "warning", reason],
    [
      "not_read with an earlier read",
      { checks: { state: "read", at: startedAt, head, settled: false, rows: [passed] } },
      "warning",
      `${reason} The last read was at ${clockTime(startedAt, { hint: false })}.`,
    ],
    ["stopped with no read", { ending: "stopped", outcome: "cancelled" }, null, "kept no read"],
    ["timed_out with no read", { ending: "timed_out", outcome: "cancelled" }, null, "kept no read"],
  ])("draws a wait that ended %s in its own tone", async (_, over, tone, words) => {
    const shell = await mountJobs([{ ...wait, ...over } as JobSummary]);
    await act(async () => showSide("checks:wait"));
    await shell.serve(() => ({}));
    expect(shell.$(".job-tab-tile")?.getAttribute("data-tone")).toBe(tone);
    const line = shell.$(".job-tab-checks > p");
    expect(line?.getAttribute("data-tone")).toBe(tone);
    expect(line?.textContent).toContain(words);
    expect(shell.head()?.textContent?.includes("Checks not read")).toBe(tone === "warning");
  });
});

describe("Sources", () => {
  it.each([
    ["not listed yet", null],
    ["unknown to the host", []],
  ])("says the scope is not known while the thread is %s", async (_, listed) => {
    showSide("sources");
    const shell = await mountShell("#thread/t1", listed);
    expect(shell.body()?.textContent).toBe("⌀ This thread's scope is not known.");
  });

  const SENT_AT = "2026-11-02T09:15:00.000Z";
  const sentChip = (id: string, title: string) => ({
    name: `context:${id}`,
    content: JSON.stringify({
      id,
      kind: "item",
      title,
      sweptAt: SENT_AT,
      completeness: "complete",
      notRead: [],
      evidence: [
        {
          source: "github",
          object: "pulls/121",
          observedAt: "2026-11-02T09:10:00.000Z",
          completeness: { kind: "complete" },
        },
        "gitlab entitlements (cut 3/5)",
      ],
    }),
  });
  const journal = (id: string, first: boolean): ThreadWireEvent[] => {
    const base = { threadId: "t1", at: 1 };
    const sent = (sequence: number, attachments: ReturnType<typeof sentChip>[]) => ({
      ...base,
      sequence,
      type: "message.sent" as const,
      messageId: `m${sequence}`,
      message: { prompt: "Why?", ...(attachments.length ? { attachments } : {}) },
    });
    return [
      { ...base, sequence: 1, type: "thread.created", thread: { scope: "entitlements" } },
      sent(2, first ? [sentChip(id, "Saved when sent")] : []),
      sent(3, [sentChip(id, "Refreshed later")]),
    ];
  };

  it.each([
    ["a row a later sweep dropped", "sync-run:gone", true],
    ["a row that survives from an older sweep", "conflict:entitlements:121", true],
    ["no matching attachment on the first message", "conflict:entitlements:121", false],
  ])("draws the starting chip as sent for %s", async (_, subject, attached) => {
    showSide("sources");
    const thread = summary({ scope: "entitlements", subject });
    const shell = await mountShell("#thread/t1", [thread], fixture, journal(subject, attached));
    const body = shell.body();
    const chip = body?.querySelector("[data-evidence-for=chip]");
    if (attached) {
      expect(chip?.querySelector(".evidence-lede")?.textContent).toBe(
        `Saved when sent · sweep ended ${clockTime(SENT_AT, { hint: false })}`,
      );
      expect(
        [...(chip?.querySelectorAll("[data-evidence-part=references] li") ?? [])].map(
          (item) => item.querySelector(".evidence-read-object")?.textContent,
        ),
      ).toEqual(["github · pulls/121", "gitlab entitlements (cut 3/5)"]);
    } else {
      expect(chip?.textContent).toBe("⌀ The chip this thread started from is not available.");
    }
    expect(chip?.querySelector("[data-evidence-part=areas]")).toBeNull();
    const scope = body?.querySelector("[data-evidence-for=scope]");
    expect(scope?.querySelector(".evidence-lede")?.textContent).toBe(
      `entitlements · sweep ended ${clockTime(fixture.sweptAt, { hint: false })}`,
    );
    expect(scope?.querySelector("[aria-label=Areas]")?.querySelectorAll("tr").length).toBe(10);
  });

  it.each([
    ["sync-run:gone", "gone"],
    ["service:partition", "partition"],
  ])("claims nothing for chip %s while its first message is not read", async (subject, scope) => {
    showSide("sources");
    const unread = { ...fixture, services: [] };
    const shell = await mountShell("#thread/t1", [summary({ scope, subject })], unread);
    const body = shell.body();
    expect(body?.querySelector("[data-evidence-for=chip]")?.textContent).toBe(
      "⌀ The chip this thread started from is not available.",
    );
    expect(body?.querySelector("[data-evidence-for=scope] [data-quiet=unread]")?.textContent).toBe(
      "⌀ This fork was not read.",
    );
  });
});

describe("Changes and the changes bar", () => {
  const HEAD = "c".repeat(40);
  const LANDED = summary({
    scope: "partition",
    title: "Fix the blob retry test",
    landsIn: {
      target: "fork-main",
      branch: "spi/t1",
      baseRef: "refs/remotes/origin/main",
      worktree: "/app/worktrees/thread-t1",
      head: HEAD,
    },
  });
  const read = (uncommitted: boolean, files: unknown[] = []) => ({
    state: "read",
    head: HEAD,
    ahead: 0,
    uncommitted,
    files,
  });
  type Shell = Awaited<ReturnType<typeof mountShell>>;
  const answer = async (shell: Shell, request: string, type: string, payload: object) => {
    const asked = [...shell.posted()].reverse().find((message) => message.type === request);
    if (!asked) throw new Error(`No ${request} was posted`);
    const reply = hostMessage({
      version: PROTOCOL_VERSION,
      id: asked.id,
      kind: "response",
      type,
      payload: { threadId: "t1", ...payload },
    });
    await act(async () => {
      changesStore.getState().receive(reply);
      publicationStore.getState().receive(reply);
    });
  };
  const button = (within: Element | null, name: string | RegExp) => {
    const found = [...(within?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
      ({ textContent }) =>
        typeof name === "string" ? textContent === name : name.test(textContent ?? ""),
    );
    if (!found) throw new Error(`No button ${name}`);
    return found;
  };
  const bar = (shell: Shell) => shell.$(".thread-dock");
  const press1 = (shell: Shell, name: string) => act(async () => button(bar(shell), name).click());
  async function fill(input: HTMLInputElement | null, text: string) {
    if (!input) throw new Error("No input");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  const ready = (more: object = {}) => ({
    publication: {
      state: "ready",
      remote: "origin",
      branch: "spi/t1",
      base: "main",
      opens: "pull-request",
      observedHead: null,
      ...more,
    },
  });
  const ONE = [{ path: "answer.txt", added: 1, removed: 0, untracked: false }];
  const REQUEST = {
    forge: "github" as const,
    repository: "Azure/osdu-spi-partition",
    requestNumber: 42,
    url: "https://github.com/Azure/osdu-spi-partition/pull/42",
  };

  it("reads the worktree again once a push took it, and stops offering that push", async () => {
    const shell = await mountShell("#thread/t1", [LANDED]);
    await answer(shell, "thread.publication", "thread.publication.result", ready());
    await answer(shell, "thread.changes", "thread.changes.result", { changes: read(true, ONE) });
    await press1(shell, "Create draft PR…");
    await act(async () => shell.$<HTMLButtonElement>(".thread-confirm .thread-go")?.click());
    const next = "e".repeat(40);
    const reads = () => shell.posted().filter(({ type }) => type === "thread.changes").length;
    const before = reads();
    const pushed = { ...LANDED.thread, pushedHead: next, request: REQUEST };
    await act(async () => threadStore.setState({ threads: [{ ...summary(pushed), sequence: 2 }] }));
    await answer(shell, "thread.publish", "thread.published", {
      publication: { outcome: "published", head: next, request: REQUEST },
    });
    await answer(
      shell,
      "thread.publication",
      "thread.publication.result",
      ready({ opens: "none", request: REQUEST, observedHead: next }),
    );
    expect(reads()).toBe(before + 1);
    await answer(shell, "thread.changes", "thread.changes.result", {
      changes: { ...read(false, ONE), ahead: 1, head: next },
    });
    expect(bar(shell)?.textContent).toContain("Pushed · up to date");
    expect(bar(shell)?.textContent).not.toContain("Push to PR #42");
  });

  it("names what an Upstream thread's changes are against only once its branch was read", async () => {
    showSide("changes");
    const landsIn = { ...LANDED.thread.landsIn, target: "upstream", baseRef: "refs/spi/upstream" };
    const thread = { ...LANDED.thread, landsIn } as ThreadSummary["thread"];
    const shell = await mountShell("#thread/t1", [summary(thread)]);
    const head = () => shell.$(".thread-changes-head h3")?.textContent;
    expect(head()).toBe("Changes against upstream");
    await answer(
      shell,
      "thread.publication",
      "thread.publication.result",
      ready({ remote: "upstream", base: "master", opens: "merge-request" }),
    );
    expect(head()).toBe("Changes against master");
  });

  it("says an Asking thread has no worktree, and offers nothing to push", async () => {
    showSide("changes");
    const shell = await mountShell("#thread/t1", [summary({ scope: "program" })]);
    await answer(shell, "thread.changes", "thread.changes.result", {
      changes: { state: "asking" },
    });
    expect(shell.body()?.textContent).toContain("has no worktree");
    expect(shell.$(".thread-changes-bar")).toBeNull();
  });

  it("lists each changed file with its counts and opens its diff", async () => {
    showSide("changes");
    const shell = await mountShell("#thread/t1", [LANDED]);
    await answer(shell, "thread.changes", "thread.changes.result", { changes: read(false) });
    expect(shell.body()?.querySelector("h3")?.textContent).toBe("Changes against main");
    await act(async () => button(shell.body(), "Refresh").click());
    await answer(shell, "thread.changes", "thread.changes.result", {
      changes: read(true, [
        { path: "answer.txt", added: 2, removed: 1, untracked: false },
        { path: "notes/new.txt", added: 2, removed: 0, untracked: true },
        { path: "z.bin", added: null, removed: null, untracked: false, unread: true },
      ]),
    });
    const rows = [...(shell.body()?.querySelectorAll<HTMLElement>(".thread-change") ?? [])];
    expect(rows.map((row) => row.textContent)).toEqual([
      "answer.txt+2 −1",
      "new.txtnew · +2 −0notes",
      "z.binnot counted",
    ]);
    expect(shell.$(".thread-bar-count")?.textContent).toBe("3 files changed +4 −1");
    await act(async () => rows[0]?.click());
    expect(shell.posted().at(-1)?.payload).toEqual({ threadId: "t1", path: "answer.txt" });
    await answer(shell, "thread.diff", "thread.diff.result", {
      path: "answer.txt",
      diff: { state: "read", patch: "@@ -1,2 +1,3 @@\n-two\n+2\n+four\n", truncated: false },
    });
    expect(
      [...(shell.body()?.querySelectorAll(".thread-diff [data-line]") ?? [])].map((line) =>
        line.getAttribute("data-line"),
      ),
    ).toEqual(["removed", "added", "added"]);
  });

  it("reads the worktree and its destination again when a turn ends", async () => {
    const shell = await mountShell("#thread/t1", [LANDED]);
    await answer(shell, "thread.changes", "thread.changes.result", { changes: read(false) });
    const asked = (type: string) => shell.posted().filter((message) => message.type === type);
    const before = ["thread.changes", "thread.publication"].map((type) => asked(type).length);
    const base = { threadId: "t1", turnId: "u1", at: 1 };
    const journal = [
      { ...base, sequence: 1, type: "turn.started", messageId: "m1" },
      { ...base, sequence: 2, type: "turn.finished", outcome: "completed" },
    ] as ThreadWireEvent[];
    for (const count of [1, 2])
      await act(async () => threadStore.setState({ events: { t1: journal.slice(0, count) } }));
    expect(["thread.changes", "thread.publication"].map((type) => asked(type).length)).toEqual(
      before.map((count) => count + 1),
    );
  });

  it("warns about a file the other side owns, and redoes it by a draft that says where", async () => {
    showSide("changes");
    const shell = await mountShell("#thread/t1", [LANDED]);
    await answer(shell, "thread.changes", "thread.changes.result", {
      changes: read(true, [
        {
          path: "partition-core/src/Main.java",
          added: 2,
          removed: 1,
          untracked: false,
          owner: "upstream",
        },
        {
          path: "provider/partition-azure/src/Azure.java",
          added: 1,
          removed: 0,
          untracked: false,
          owner: "fork",
        },
        { path: "unknown/file.txt", added: 1, removed: 0, untracked: false },
      ]),
    });
    expect(
      [...(shell.body()?.querySelectorAll(".thread-change small") ?? [])].map(
        ({ textContent }) => textContent,
      ),
    ).toEqual([
      "partition-core/src · Upstream's code",
      "provider/partition-azure/src · SPI's own code",
      "unknown",
    ]);
    expect(shell.body()?.querySelectorAll(".thread-owner-mismatch")).toHaveLength(1);
    expect(shell.$(".thread-bar--warn")?.textContent).toContain(
      "Upstream owns Main.java · the next sync overwrites a change made here",
    );
    await act(async () => button(shell.$(".thread-bar--warn"), "Redo upstream").click());
    const text =
      "Redo the change to partition-core/src/Main.java upstream, for a merge request there.";
    expect(threadStore.getState().draft).toMatchObject({ scope: "partition", text });
    expect(threadStore.getState().draft).not.toHaveProperty("landsIn");
    expect(shell.posted().filter(({ type }) => type === "thread.start")).toEqual([]);
    expect(window.location.hash).toBe("#thread/new");
    expect(shell.$<HTMLTextAreaElement>("textarea[aria-label='Message Copilot']")?.value).toBe(
      text,
    );
    await act(async () => shell.$('button[aria-label="Send"]')?.click());
    const start = [...shell.posted()].reverse().find((message) => message.type === "thread.start");
    expect(start?.payload).toEqual({ scope: "partition", title: text });
  });

  it("says the worktree was not read, and draws no bar from it", async () => {
    showSide("changes");
    const shell = await mountShell("#thread/t1", [LANDED]);
    await answer(shell, "thread.changes", "thread.changes.result", {
      changes: { state: "not read", reason: "Git is unavailable." },
    });
    expect(shell.body()?.querySelector("[data-quiet=not-read]")?.textContent).toBe(
      "⌀ The worktree was not read. Git is unavailable.",
    );
    expect(shell.$(".thread-changes-bar")).toBeNull();
  });

  it("asks before it opens a request, with the head and the title it shows", async () => {
    const shell = await mountShell("#thread/t1", [LANDED]);
    await answer(
      shell,
      "thread.publication",
      "thread.publication.result",
      ready({ observedHead: "b".repeat(40) }),
    );
    await answer(shell, "thread.changes", "thread.changes.result", { changes: read(true, ONE) });
    const renamed = summary({ ...LANDED.thread, title: "Retry the blob read" });
    await act(async () => threadStore.setState({ threads: [renamed] }));
    await press1(shell, "Create draft PR…");
    const published = () => shell.posted().filter(({ type }) => type === "thread.publish");
    expect(published()).toHaveLength(0);
    const form = shell.$(".thread-confirm");
    expect(form?.textContent).toContain("spi/t1");
    expect(form?.querySelector("input")?.value).toBe("Retry the blob read");
    await fill(form?.querySelector("input") ?? null, "Wait for the backoff");
    await act(async () => shell.$<HTMLButtonElement>(".thread-confirm .thread-go")?.click());
    expect(published().map(({ payload }) => payload)).toEqual([
      {
        threadId: "t1",
        head: HEAD,
        observedHead: "b".repeat(40),
        title: "Wait for the backoff",
      },
    ]);
    expect(shell.$(".thread-confirm")).toBeNull();
    await answer(shell, "thread.publish", "thread.published", {
      publication: { outcome: "published", head: HEAD, request: REQUEST },
    });
    expect(shell.$(".thread-bar-where")?.textContent).toBe("Updates PR #42");
  });

  it("holds a push that touches .github/ until its value is typed, and sends that value", async () => {
    const shell = await mountShell("#thread/t1", [
      summary({ ...LANDED.thread, request: REQUEST, pushedHead: "a".repeat(40) }),
    ]);
    await answer(shell, "thread.changes", "thread.changes.result", {
      changes: read(true, [{ ...ONE[0], path: ".github/workflows/build.yml" }]),
    });
    const guarded = ready({
      opens: "none",
      observedHead: "a".repeat(40),
      request: REQUEST,
      githubConfirmation: { kind: "request", value: "42" },
    });
    await answer(shell, "thread.publication", "thread.publication.result", guarded);
    const push = () => button(bar(shell), /^Push to PR/u);
    expect(bar(shell)?.textContent).toContain("type 42 to push");
    expect(push().disabled).toBe(true);
    await fill(shell.$<HTMLInputElement>(".thread-guard"), "42");
    expect(push().disabled).toBe(false);
    await act(async () => push().click());
    expect(shell.posted().filter(({ type }) => type === "thread.publish")).toMatchObject([
      {
        payload: {
          head: HEAD,
          observedHead: "a".repeat(40),
          githubConfirmation: "42",
          updates: 42,
        },
      },
    ]);
  });

  it("offers a new request once the host finds the recorded one finished", async () => {
    const pushedHead = "a".repeat(40);
    const thread = { ...LANDED.thread, request: REQUEST, pushedHead };
    const shell = await mountShell("#thread/t1", [summary(thread)]);
    await answer(shell, "thread.changes", "thread.changes.result", { changes: read(true, ONE) });
    const open = ready({ opens: "none", observedHead: pushedHead, request: REQUEST });
    await answer(shell, "thread.publication", "thread.publication.result", open);
    await press1(shell, "Push to PR #42");
    await answer(shell, "thread.publish", "thread.published", {
      publication: { outcome: "refused", reason: "PR #42 is no longer open." },
    });
    expect(shell.$(".thread-bar--warn")?.textContent).toMatch(
      /^Not pushed · PR #42 is no longer open\./u,
    );
    await answer(
      shell,
      "thread.publication",
      "thread.publication.result",
      ready({ observedHead: pushedHead }),
    );
    expect(shell.$(".thread-bar-where")?.textContent).toBe("PR → main");
    await press1(shell, "Create draft PR…");
    await act(async () => shell.$<HTMLButtonElement>(".thread-confirm .thread-go")?.click());
    const sent = shell.posted().filter(({ type }) => type === "thread.publish");
    expect(sent.map(({ payload }) => (payload as { updates?: number }).updates)).toEqual([
      42,
      undefined,
    ]);
  });

  const closedInSweep = () => {
    const body = structuredClone(fixture);
    body.services
      ?.find(({ service }) => service === "partition")
      ?.work?.pulls.rows.unshift({
        url: REQUEST.url,
        number: 42,
        title: "Retry",
        state: "closed",
        head: "spi/t1",
        base: "main",
      });
    return body;
  };

  it.each([
    ["the sweep last saw it closed", "fork-main", "Push to PR #42"],
    ["the thread started from it", "request", "Push to PR #42's branch"],
  ])("takes a request the host finds open over the sweep, where %s", async (_, target, words) => {
    const body = closedInSweep();
    const landsIn = {
      ...LANDED.thread.landsIn,
      target,
      ...(target === "request" ? { ...REQUEST, url: undefined, sourceBranch: "spi/t1" } : {}),
    } as typeof LANDED.thread.landsIn;
    const thread = { ...LANDED.thread, landsIn, request: REQUEST, pushedHead: HEAD };
    const shell = await mountShell("#thread/t1", [summary(thread)], body);
    await answer(shell, "thread.changes", "thread.changes.result", { changes: read(true, ONE) });
    const open = ready({ opens: "none", observedHead: HEAD, request: REQUEST });
    await answer(shell, "thread.publication", "thread.publication.result", open);
    expect(button(bar(shell), words).disabled).toBe(false);
  });

  it.each([
    ["finished", "Push to PR #42", "Create draft PR…"],
    ["open", "Create draft PR…", "Push to PR #42"],
  ])("takes a request a later sweep read as %s over the forge's answer", async (...row) => {
    const [state, before, after] = row;
    const thread = { ...LANDED.thread, request: REQUEST, pushedHead: HEAD };
    const shell = await mountShell("#thread/t1", [summary(thread)]);
    await answer(shell, "thread.changes", "thread.changes.result", { changes: read(true, ONE) });
    const older = {
      guardedPath: ".github/CODEOWNERS",
      githubConfirmation:
        state === "finished" ? { kind: "request", value: "42" } : { kind: "branch", value: "main" },
    };
    const open = state === "finished" ? { opens: "none", request: REQUEST } : {};
    const found = ready({ observedHead: HEAD, ...older, ...open });
    await answer(shell, "thread.publication", "thread.publication.result", found);
    const sweep = async (minutes: number) => {
      const body = closedInSweep();
      const pulls = body.services?.find(({ service }) => service === "partition")?.work?.pulls;
      if (!pulls?.rows[0]) throw new Error("No pull requests");
      const checks = { state: null, passed: 0, failed: [] };
      if (state === "open")
        Object.assign(pulls.rows[0], { state, draft: false, labels: [], checks });
      pulls.at = new Date(Date.now() + minutes * 60_000).toISOString();
      body.sweptAt = new Date(Date.now() + 3_600_000).toISOString();
      await act(async () => watchStore.setState({ snapshot: { cursor: body.cursor, body } }));
    };
    await sweep(-1);
    await act(async () => button(bar(shell), before).click());
    expect(shell.$(".thread-confirm") !== null).toBe(state === "open");
    await sweep(1);
    expect(shell.$(".thread-confirm")).toBeNull();
    button(bar(shell), after);
    const asked = (request: string) => shell.posted().filter(({ type }) => type === request);
    expect(asked("thread.publication")).toHaveLength(1);
    if (state === "finished") await press1(shell, after);
    const word = state === "finished" ? "main" : "42";
    expect(bar(shell)?.textContent).toContain(`type ${word} to push`);
    await fill(shell.$<HTMLInputElement>(".thread-guard"), word);
    await act(async () => shell.$<HTMLButtonElement>(".thread-go")?.click());
    const [sent] = asked("thread.publish").map(({ payload }) => payload);
    expect(sent).toMatchObject({ githubConfirmation: word });
    expect((sent as { updates?: number }).updates).toBe(state === "finished" ? undefined : 42);
  });

  it("drops an answer asked for before a press, and takes the press's own", async () => {
    const thread = { ...LANDED.thread, pushedHead: HEAD };
    const shell = await mountShell("#thread/t1", [summary(thread)]);
    await answer(shell, "thread.changes", "thread.changes.result", { changes: read(true, ONE) });
    const none = ready({ observedHead: HEAD });
    await answer(shell, "thread.publication", "thread.publication.result", none);
    await act(async () => publicationStore.getState().read("t1"));
    const pill = () => bar(shell)?.querySelector(".thread-changes-bar")?.textContent;
    await press1(shell, "Create draft PR…");
    await act(async () => shell.$<HTMLButtonElement>(".thread-confirm .thread-go")?.click());
    const stale = { ...REQUEST, requestNumber: 7, url: REQUEST.url.replace("42", "7") };
    const old = ready({ opens: "none", observedHead: HEAD, request: stale });
    await answer(shell, "thread.publication", "thread.publication.result", old);
    expect(pill()).not.toContain("PR #7");
    await answer(shell, "thread.publish", "thread.published", {
      publication: { outcome: "pushed", head: HEAD, request: REQUEST },
    });
    expect(pill()).toContain("Updates PR #42");
  });

  it("drops the unconfirmed line once the host finds the request open", async () => {
    const shell = await mountShell("#thread/t1", [LANDED]);
    await answer(shell, "thread.publication", "thread.publication.result", ready());
    await answer(shell, "thread.changes", "thread.changes.result", { changes: read(false, ONE) });
    await press1(shell, "Create draft PR…");
    await act(async () => shell.$<HTMLButtonElement>(".thread-confirm .thread-go")?.click());
    const pushed = summary({ ...LANDED.thread, pushedHead: HEAD });
    await act(async () => threadStore.setState({ threads: [{ ...pushed, sequence: 2 }] }));
    await answer(shell, "thread.publish", "thread.published", {
      publication: { outcome: "not known", reason: "Timed out.", pushed: true },
    });
    expect(shell.$(".thread-bar--warn")).not.toBeNull();
    await answer(
      shell,
      "thread.publication",
      "thread.publication.result",
      ready({ opens: "none", observedHead: HEAD, request: REQUEST }),
    );
    expect(shell.$(".thread-bar--warn")).toBeNull();
    expect(bar(shell)?.textContent).toContain("PR #42");
  });

  it("offers Update when the branch moved, and Check again when a push is not confirmed", async () => {
    const shell = await mountShell("#thread/t1", [LANDED]);
    await answer(shell, "thread.publication", "thread.publication.result", ready());
    await answer(shell, "thread.changes", "thread.changes.result", { changes: read(true, ONE) });
    const open = async (publication: object) => {
      await press1(shell, "Create draft PR…");
      await act(async () => shell.$<HTMLButtonElement>(".thread-confirm .thread-go")?.click());
      await answer(shell, "thread.publish", "thread.published", { publication });
    };
    await open({ outcome: "refused", code: "moved", reason: "The branch moved." });
    expect(shell.$(".thread-bar--warn")?.textContent).toMatch(/^spi\/t1 moved.*push refused/u);
    await press1(shell, "Update");
    expect(shell.$(".thread-bar--warn")).toBeNull();
    await answer(
      shell,
      "thread.publication",
      "thread.publication.result",
      ready({ observedHead: "e".repeat(40) }),
    );
    await open({ outcome: "not known", reason: "The forge did not return the request URL." });
    expect(shell.$(".thread-bar--warn")?.textContent).toContain("Push not confirmed");
    await answer(
      shell,
      "thread.publication",
      "thread.publication.result",
      ready({ observedHead: HEAD }),
    );
    await press1(shell, "Check again");
    expect(shell.$(".thread-bar--warn")).toBeNull();
  });

  it.each(["failed", "not known"] as const)(
    "offers the request again from the pushed head when opening it was %s",
    async (outcome) => {
      const shell = await mountShell("#thread/t1", [LANDED]);
      await answer(shell, "thread.publication", "thread.publication.result", ready());
      await answer(shell, "thread.changes", "thread.changes.result", { changes: read(false, ONE) });
      await press1(shell, "Create draft PR…");
      await act(async () => shell.$<HTMLButtonElement>(".thread-confirm .thread-go")?.click());
      const pushed = summary({ ...LANDED.thread, pushedHead: HEAD });
      await act(async () => threadStore.setState({ threads: [{ ...pushed, sequence: 2 }] }));
      await answer(shell, "thread.publish", "thread.published", {
        publication: { outcome, reason: "HTTP 502.", pushed: true },
      });
      expect(shell.$(".thread-bar--warn")?.textContent).toMatch(/^PR not confirmed · HTTP 502\./u);
      expect(button(bar(shell), "Create draft PR…").disabled).toBe(true);
      await answer(
        shell,
        "thread.publication",
        "thread.publication.result",
        ready({ observedHead: HEAD }),
      );
      await press1(shell, "Check again");
      await answer(
        shell,
        "thread.publication",
        "thread.publication.result",
        ready({ observedHead: HEAD }),
      );
      expect(shell.$(".thread-bar-where")?.textContent).toBe("Pushed · up to date");
      await press1(shell, "Create draft PR…");
      await act(async () => shell.$<HTMLButtonElement>(".thread-confirm .thread-go")?.click());
      expect(
        shell
          .posted()
          .filter(({ type }) => type === "thread.publish")
          .at(-1)?.payload,
      ).toMatchObject({ head: HEAD, observedHead: HEAD });
    },
  );

  it("asks for the word the last read wants, not the one a refused press named", async () => {
    const shell = await mountShell("#thread/t1", [LANDED]);
    const guarded = (value: string, more: object = {}) =>
      ready({
        githubConfirmation: { kind: value === "main" ? "branch" : "request", value },
        guardedPath: ".github/ci.yml",
        ...more,
      });
    const publication = (payload: object) =>
      answer(shell, "thread.publication", "thread.publication.result", payload);
    await publication(guarded("main"));
    await answer(shell, "thread.changes", "thread.changes.result", { changes: read(true, ONE) });
    await press1(shell, "Create draft PR…");
    await fill(shell.$<HTMLInputElement>(".thread-guard"), "main");
    await act(async () => shell.$<HTMLButtonElement>(".thread-confirm .thread-go")?.click());
    const reason = "This push changes .github/. Type request number 42 to confirm.";
    await answer(shell, "thread.publish", "thread.published", {
      publication: { outcome: "refused", code: "confirm", reason },
    });
    const strip = () => shell.$(".thread-bar--warn")?.textContent;
    await publication(guarded("42", { opens: "none", request: REQUEST }));
    expect(strip()).toMatch(/^Not pushed · Changes \.github\/ci\.yml · type 42 to push/u);
    await act(async () => publicationStore.getState().read("t1"));
    await publication(guarded("main"));
    expect(strip()).toMatch(/type main to push/u);
    await act(async () => publicationStore.getState().read("t1"));
    await publication(ready());
    expect(strip()).toBeUndefined();
  });

  it("gives an off step's reason a line of its own, and Check again reads it anew", async () => {
    const shell = await mountShell("#thread/t1", [LANDED]);
    const publication = (payload: object) =>
      answer(shell, "thread.publication", "thread.publication.result", payload);
    await publication({ publication: { state: "not read", reason: "The remote was not read." } });
    await answer(shell, "thread.changes", "thread.changes.result", { changes: read(true, ONE) });
    expect(shell.$(".thread-bar--warn")?.textContent).toMatch(/^The remote was not read\./u);
    await press1(shell, "Check again");
    expect(shell.$(".thread-bar--warn")).toBeNull();
    await publication(ready());
    expect(shell.$(".thread-bar--warn")).toBeNull();
    expect(button(bar(shell), "Create draft PR…").disabled).toBe(false);
  });

  describe("a strip and the bar never disagree once a push answered and the remote was read", () => {
    const OTHER = "a".repeat(40);
    const none = { observedHead: null };
    const reason = "PR #42 is open from spi/t1 into release.";
    const open = { observedHead: HEAD, opens: "none", request: REQUEST };
    const reads = (recorded: boolean): Record<string, object | undefined> => ({
      "not back yet": undefined,
      ...(recorded
        ? { "went back": ready({ observedHead: OTHER, movedBack: true }) }
        : { "is not there": ready(none) }),
      "holds the branch": ready({ observedHead: HEAD }),
      "holds the branch, with its request": ready(open),
      "moved on": ready({ observedHead: OTHER }),
      "holds it, with a request elsewhere": ready({
        ...open,
        elsewhere: { base: "release", reason },
      }),
      "was not read": { publication: { state: "not read", reason: "Offline." } },
      ...(recorded
        ? {
            "dropped the branch": {
              publication: { state: "unavailable", reason: "Deleted.", gone: true },
            },
          }
        : {}),
      "takes no push": {
        publication: { state: "unavailable", reason: "none", url: "https://x.org/y" },
      },
    });
    const outcomes: Record<string, object> = {
      moved: { outcome: "refused", code: "moved", reason: "Moved." },
      "wants a word": { outcome: "refused", code: "confirm", reason: "Type main." },
      refused: { outcome: "refused", reason: "Refused. Nothing was pushed." },
      failed: { outcome: "failed", reason: "Failed." },
      "not known": { outcome: "not known", reason: "In doubt." },
      "request failed": { outcome: "failed", reason: "Failed.", pushed: true },
      "request not known": { outcome: "not known", reason: "In doubt.", pushed: true },
    };

    it.each([
      ["clean, with no push recorded", false, false],
      ["clean, with its push recorded", false, true],
      ["changed again, with no push recorded", true, false],
      ["changed again, with its push recorded", true, true],
    ])("%s", async (_, uncommitted, recorded) => {
      const thread = recorded ? summary({ ...LANDED.thread, pushedHead: HEAD }) : LANDED;
      const shell = await mountShell("#thread/t1", [thread]);
      await answer(shell, "thread.changes", "thread.changes.result", {
        changes: read(uncommitted, ONE),
      });
      const pairs: string[] = [];
      for (const [said, outcome] of Object.entries(outcomes))
        for (const [found, later] of Object.entries(reads(recorded))) {
          await act(async () => {
            const store = publicationStore.getState();
            store.update("t1");
            store.publish("t1", HEAD, null, "Title");
          });
          await answer(shell, "thread.publish", "thread.published", { publication: outcome });
          if (later) {
            await act(async () => publicationStore.getState().read("t1"));
            await answer(shell, "thread.publication", "thread.publication.result", later);
          }
          const strips = [...shell.layout.querySelectorAll(".thread-bar--warn .thread-bar-words")];
          const strip = strips.map(({ textContent }) => textContent).join(" + ");
          const where = shell.$(".thread-bar-where")?.textContent;
          pairs.push(`${said} | ${found} | ${strip || "none"} | ${where}`);
        }
      // Nothing says more of a moved branch until the next read, which ends that strip.
      const answered = pairs.filter((pair) => !pair.startsWith("moved | not back yet"));
      const wrong = answered.filter((pair) =>
        /\| (?:Not pushed|Push not confirmed|Deleted|.* moved|.*Nothing was pushed).*\| Pushed/u.test(
          pair,
        ),
      );
      expect(wrong).toEqual([]);
      // Only a read of the request, or a push in doubt that landed, takes a reason away.
      const silent = pairs.filter(
        (pair) =>
          /^(?:refused|failed|request failed|request not known) \| (?!.*, with).*\| none/u.test(
            pair,
          ) || /^not known .*\| none \| (?!Pushed)/u.test(pair),
      );
      expect(silent).toEqual([]);
    });
  });

  it("reads the remote again when the host restarts during a push", async () => {
    const shell = await mountShell("#thread/t1", [LANDED]);
    await answer(shell, "thread.publication", "thread.publication.result", ready());
    await answer(shell, "thread.changes", "thread.changes.result", { changes: read(false, ONE) });
    await press1(shell, "Create draft PR…");
    await act(async () => shell.$<HTMLButtonElement>(".thread-confirm .thread-go")?.click());
    const reads = () => shell.posted().filter(({ type }) => type === "thread.publication").length;
    const before = reads();
    const hello = { version: PROTOCOL_VERSION, id: "hello", kind: "event", type: "host.hello" };
    await act(async () =>
      publicationStore.getState().receive(hostMessage({ ...hello, payload: { pid: 2 } })),
    );
    const strip = () => shell.$(".thread-bar--warn .thread-bar-words")?.textContent;
    expect(strip()).toBe("Push not confirmed · The host restarted while publishing.");
    expect(reads()).toBe(before + 1);
    const pushed = ready({ observedHead: HEAD });
    await answer(shell, "thread.publication", "thread.publication.result", pushed);
    expect(strip()).toBeUndefined();
  });

  it("discards the branch only once asked twice, and says why when the host keeps it", async () => {
    const shell = await mountShell("#thread/t1", [LANDED]);
    await answer(shell, "thread.publication", "thread.publication.result", ready());
    await answer(shell, "thread.changes", "thread.changes.result", { changes: read(true, ONE) });
    const sent = () => shell.posted().filter(({ type }) => type === "thread.discard");
    await press1(shell, "Discard");
    await press1(shell, "Keep");
    await press1(shell, "Discard");
    expect(sent()).toHaveLength(0);
    await act(async () => button(shell.$("[role=alertdialog]"), "Discard").click());
    expect(sent().map(({ payload }) => payload)).toEqual([{ threadId: "t1" }]);
    const [asked] = sent();
    await act(async () =>
      threadStore.getState().receive(
        hostMessage({
          version: PROTOCOL_VERSION,
          id: asked?.id,
          kind: "response",
          type: "thread.discarded",
          payload: {
            threadId: "t1",
            discarded: { outcome: "refused", reason: "The branch was pushed." },
          },
        }),
      ),
    );
    expect(shell.$(".thread-bar--warn")?.textContent).toBe(
      "Not discarded · The branch was pushed.",
    );
    const strip = () => shell.$(".thread-bar--warn")?.textContent;
    const offered = () => shell.$(".thread-changes-bar")?.textContent?.includes("Discard");
    expect(offered()).toBe(true);
    const publication = (more: object) =>
      answer(shell, "thread.publication", "thread.publication.result", ready(more));
    await publication({ observedHead: HEAD });
    expect(offered()).toBe(false);
    expect(strip()).toBe("Not discarded · The branch was pushed.");
    await act(async () => publicationStore.getState().read("t1"));
    await publication({ observedHead: HEAD, opens: "none", request: REQUEST });
    expect(strip()).toBeUndefined();
  });
});

it.each([
  ["program", "indexer-queue PR #61", "indexer-queue"],
  ["indexer", "indexer-queue PR #61", undefined],
  ["indexer", "PR #61", "indexer"],
  ["indexer-queue", "indexer-queue PR #61", "indexer-queue"],
])(
  "links a request in the %s thread's answer %s only in the service it names",
  async (scope, text, fork) => {
    const at = { threadId: "t1", at: 1 };
    const shell = await mountShell("#thread/t1", [summary({ scope, title: "Requests" })], fixture, [
      { ...at, sequence: 1, type: "thread.created", thread: { scope, title: "Requests" } },
      { ...at, sequence: 2, type: "message.sent", messageId: "m1", message: { prompt: "Which?" } },
      { ...at, sequence: 3, type: "turn.started", turnId: "u1", messageId: "m1" },
      { ...at, sequence: 4, type: "assistant.delta", turnId: "u1", text },
      { ...at, sequence: 5, type: "turn.finished", turnId: "u1", outcome: "completed" },
    ]);
    expect(document.body.textContent).toContain("#61");
    expect(shell.$("a.thread-pill")?.getAttribute("href")).toBe(
      fork && `https://github.com/Azure/osdu-spi-${fork}/pull/61`,
    );
  },
);
