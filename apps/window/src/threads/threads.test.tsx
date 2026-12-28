// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  FocusItemSchema,
  type Message,
  type PlaceVisual,
  PROTOCOL_VERSION,
  type RolloutProgress,
  type ThreadWireEvent,
  TodayLineSchema,
  ViewSnapshotSchema,
} from "@spi-code/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFixture, readGenerated } from "../../../../scripts/watch-generated.mjs";
import { goBack, openEvidence, routeHash, setOpenSelection } from "../app/navigation.js";
import { Shell } from "../app/Shell.js";
import { todayContent } from "../components/opened-body/content.js";
import { askTarget, OpenedBody } from "../components/opened-body/OpenedBody.js";
import recorded from "../components/opened-body/sweep-1116.json?raw";
import { COLLAPSE_STORAGE_KEY } from "../components/sidebar/collapse.js";
import { ThreadRow } from "../components/sidebar/ThreadRows.js";
import { pin, readPins, unpin } from "../store/pins.js";
import { watchStore } from "../store/watch.js";
import { fixtureLoader, hostMessage, installSpi } from "../test-utils/harness.js";
import { upstreamSession } from "../views/upstream/session.js";
import { MODELS_STORAGE_KEY, startOn } from "./model-prefs.js";
import { scopePickerStore } from "./picker.js";
import { statusWord } from "./status.js";
import {
  CHIP_ONLY_PROMPT,
  type ChipResult,
  type RolloutCommit,
  type ThreadSummary,
  threadChoice,
  threadStore,
} from "./store.js";

type Request = Extract<Message, { kind: "request" }>;
type Status = ThreadSummary["status"];

const sweep = JSON.parse(recorded);
const lines = TodayLineSchema.array().parse(sweep.lines);
const items = FocusItemSchema.array().parse(sweep.items);
const place = { label: "Today › Blocked", destination: { kind: "today" } } as const;
const line = (id: string) => {
  const found = lines.find((entry) => entry.id === id);
  if (!found) throw new Error(`Missing fixture line ${id}`);
  return found;
};
/** One member, fork indexer: the row Ask about this scopes to indexer. */
const halted = todayContent({ line: line("blocked:sync-run:indexer"), items, place });
/** Five forks: no one fork to scope a thread to. */
const blocker = todayContent({ line: line("waiting:blocker:stack:lanes:gate2"), items, place });
const PACKED: ChipResult = {
  ok: true,
  id: "sync-run:indexer",
  sweptAt: "2026-11-16T13:50:00Z",
  trimmed: true,
  bytes: 1234,
  attachment: {
    name: "context:sync-run:indexer",
    content: '{"id":"sync-run:indexer","trimmed":"Over 6000 UTF-8 bytes: left out why."}',
  },
};

/** A host that answers the thread routes from what the window sent it, and nothing else. */
function fakeHost() {
  let deliver: (message: unknown) => void = () => {};
  const posted: Request[] = [];
  const started: { id: string; thread: ThreadSummary["thread"] }[] = [];
  const statuses = new Map<string, Status>();
  const details = new Map<string, Partial<Omit<ThreadSummary, "id" | "thread">>>();
  const chips = new Map<string, ChipResult>();
  const subscriptions = new Map<string, string>();
  const failing = new Set<Request["type"]>();
  let rollouts = 0;
  /** The rollout commits the host proved, which a list carries once there are any. */
  const commits: RolloutCommit[] = [];
  /** Proved commits only the host's search reaches, past its newest twenty. */
  const archive: RolloutCommit[] = [];
  const silent = new Set<Request["type"]>();
  /** No port yet: the preload throws, as it does before the host port arrives. */
  let offline = false;
  let refuseStart: { code: string; message: string } | undefined;
  let notLanded: string | undefined;
  /** What a refusal adds to its code and message, as whether the host recorded a send. */
  let refusal: Record<string, unknown> = {};
  const send = (type: string, id: string, payload: unknown, kind = "response") =>
    deliver({ version: PROTOCOL_VERSION, id, kind, type, payload });
  const summaries = () =>
    started.map(({ id, thread }) => ({
      id,
      thread,
      status: statuses.get(id) ?? "Working",
      sequence: 1,
      updatedAt: 1,
      activeAt: 1,
      settledAt: statuses.get(id) === "Settled" ? 1 : null,
      unread: false,
      ...details.get(id),
    }));
  let phases = false;
  const listing = () => ({
    threads: summaries(),
    ...(phases ? { phases } : {}),
    ...(commits.length > 0 ? { rollouts: commits } : {}),
  });
  const answer = (request: Request) => {
    if (offline) throw new Error("Host port is not connected");
    posted.push(request);
    if (request.type === "thread.subscribe")
      subscriptions.set(request.payload.threadId, request.id);
    if (silent.has(request.type)) return;
    if (failing.has(request.type))
      return send("error", request.id, {
        code: "host_failed",
        message: "Host request failed",
        ...refusal,
      });
    switch (request.type) {
      case "thread.access": {
        const { threadId, accessMode } = request.payload;
        const row = started.find(({ id }) => id === threadId);
        if (row) row.thread = { ...row.thread, accessMode };
        return send("thread.access-changed", request.id, request.payload);
      }
      case "threads.list":
        return send("threads.result", request.id, listing());
      case "thread.chip":
        return send(
          "thread.chip.result",
          request.id,
          chips.get(request.payload.id) ?? {
            ok: false,
            id: request.payload.id,
            reason: "No sweep has been saved.",
          },
        );
      case "thread.start": {
        if (refuseStart) return send("error", request.id, refuseStart);
        const id = `t${started.length + 1}`;
        const { landsIn: asked, ...identity } = request.payload;
        const landsIn =
          asked && asked.target !== "asking" && !notLanded
            ? {
                target: asked.target,
                branch: "spi/work",
                baseRef: "refs/remotes/origin/main",
                worktree: "/w",
                head: "a".repeat(40),
              }
            : { target: "asking" as const };
        started.push({ id, thread: { ...identity, landsIn } as ThreadSummary["thread"] });
        return send("thread.started", request.id, {
          threadId: id,
          landsIn,
          thread: summaries().find((summary) => summary.id === id),
          ...(notLanded ? { notice: notLanded } : {}),
        });
      }
      case "thread.rollout.search":
        return send("thread.rollout.search.result", request.id, {
          rollouts: archive.filter(({ sha }) => sha.startsWith(request.payload.prefix)),
        });
      case "thread.rollout": {
        const { sha } = request.payload;
        const known = started.find(
          ({ id, thread }) => thread.rollout === sha && statuses.get(id) !== "Settled",
        );
        const id = known?.id ?? `r${++rollouts}`;
        if (!known)
          started.push({
            id,
            thread: {
              scope: "template",
              title: `Rollout ${sha.slice(0, 7)}`,
              rollout: sha,
              landsIn: { target: "asking" },
            },
          });
        statuses.set(id, "Open");
        return send("thread.rollout.result", request.id, {
          threadId: id,
          thread: summaries().find((summary) => summary.id === id),
        });
      }
      case "thread.subscribe":
        return send(
          "thread.events",
          request.id,
          { threadId: request.payload.threadId, events: [] },
          "event",
        );
      case "thread.send":
        return send("thread.sent", request.id, {
          threadId: request.payload.threadId,
          outcome: "completed",
        });
      case "thread.approval":
        return send("thread.approval.result", request.id, {
          threadId: request.payload.threadId,
          approvalId: request.payload.approvalId,
          decided: true,
        });
      case "thread.settle":
        if (["Working", "Waiting on you"].includes(statuses.get(request.payload.threadId) ?? "")) {
          return send("error", request.id, {
            code: "thread_busy",
            message: "The thread is still running.",
          });
        }
        statuses.set(request.payload.threadId, "Settled");
        return send("thread.settled", request.id, request.payload);
      case "thread.unsettle":
        statuses.set(request.payload.threadId, "Open");
        return send("thread.unsettled", request.id, { threadId: request.payload.threadId });
      case "thread.delete": {
        const { threadId } = request.payload;
        started.splice(0, started.length, ...started.filter(({ id }) => id !== threadId));
        return send("thread.deleted", request.id, { threadId, deleted: true });
      }
      case "thread.seen":
        return send("thread.seen.result", request.id, { threadId: request.payload.threadId });
      case "models.list":
        return send("models.result", request.id, {
          models: [
            { id: "sonnet", name: "Sonnet", policy: { state: "enabled", reason: "not known" } },
            {
              id: "opus",
              name: "Opus",
              reasoning: { supported: true, levels: ["high"], defaultLevel: "high" },
              policy: { state: "enabled", reason: "not known" },
            },
          ],
          account: { login: "operator" },
        });
      default:
        return;
    }
  };
  return {
    posted,
    chips,
    statuses,
    commits,
    archive,
    failing,
    silent,
    hello: () => {
      offline = false;
      send("host.hello", "hello", { pid: 1 }, "event");
    },
    disconnect: () => {
      offline = true;
    },
    refuseStart: (refused?: { code: string; message: string }) => {
      refuseStart = refused;
    },
    /** A destination the host could not start, so the thread is left on Asking. */
    failLanding: (why: string) => {
      notLanded = why;
    },
    refuseWith: (extra: Record<string, unknown>) => {
      refusal = extra;
    },
    unavailable: (message: string) =>
      send("error", "host-supervisor", { code: "host_unavailable", message }),
    connect: (listener: (message: unknown) => void) => {
      deliver = listener;
      return () => {};
    },
    answer,
    addThread: (
      id: string,
      thread: ThreadSummary["thread"],
      status: Status,
      detail: Partial<Omit<ThreadSummary, "id" | "thread">> = {},
    ) => {
      if (!started.some((entry) => entry.id === id)) started.push({ id, thread });
      statuses.set(id, status);
      details.set(id, detail);
    },
    replyToLatest: (type: Request["type"], payload: unknown) => {
      const request = [...posted].reverse().find((entry) => entry.type === type);
      if (!request) throw new Error(`No posted ${type}`);
      const reply =
        type === "thread.settle"
          ? "thread.settled"
          : type === "thread.delete"
            ? "thread.deleted"
            : "thread.unsettled";
      send(reply, request.id, payload);
    },
    /** Answers a request the host held silent, by default the latest of its type, with this reply. */
    reply: (type: Request["type"], reply: string, payload: unknown, id?: string) =>
      send(
        reply,
        id ?? posted.filter((request) => request.type === type).at(-1)?.id ?? "",
        payload,
      ),
    sent: (type: Request["type"]) => posted.filter((request) => request.type === type),
    /** Answers the latest request of a type the host held silent, as it would have. */
    release: (type: Request["type"]) => {
      silent.delete(type);
      const request = posted.filter((entry) => entry.type === type).at(-1);
      if (!request) throw new Error(`No posted ${type}`);
      posted.splice(posted.indexOf(request), 1);
      answer(request);
    },
    runPhases: () => {
      phases = true;
    },
    relist: (id = "push") => send("threads.result", id, listing()),
    fail: (id: string, extra: Record<string, unknown> = refusal) =>
      send("error", id, { code: "host_failed", message: "Host request failed", ...extra }),
    events: (threadId: string, events: ThreadWireEvent[], id = subscriptions.get(threadId) ?? "") =>
      send("thread.events", id, { threadId, events }, "event"),
  };
}

const summary = (id: string): ThreadSummary => ({
  id,
  thread: { scope: "partition", landsIn: { target: "asking" } },
  status: "Open",
  sequence: 1,
  updatedAt: 1,
  activeAt: 1,
  settledAt: null,
  unread: false,
});

const loadFixture = fixtureLoader(readFixture);
const initialThreads = threadStore.getState();
let host: ReturnType<typeof fakeHost>;
let harness: ReturnType<typeof installSpi>;
let roots: Root[] = [];
let container: HTMLDivElement;

beforeEach(async () => {
  host = fakeHost();
  harness = installSpi({
    onMessage: host.connect,
    postMessage: (message) => host.answer(message as Request),
  });
  threadStore.setState(initialThreads, true);
  scopePickerStore.setState({ picking: null });
  const body = loadFixture("snapshot-1106.json");
  watchStore.setState({ snapshot: { cursor: body.cursor, body }, setup: null });
  window.location.hash = "#today";
  container = document.createElement("div");
  document.body.append(container);
  roots = [createRoot(container)];
  await act(async () => roots[0]?.render(<Shell />));
});

afterEach(async () => {
  // The store outlives a test, and so does a message no host answered.
  await act(async () => host.unavailable("The test ended."));
  for (const root of roots) await act(async () => root.unmount());
  localStorage.removeItem(MODELS_STORAGE_KEY);
  container.remove();
  harness.restore();
});

/** The row an opened body was drawn in, so its Ask about this is the one a test presses. */
let openedRow: HTMLElement | undefined;

async function openRow(content: typeof halted) {
  const row = document.createElement("div");
  openedRow = row;
  container.append(row);
  const root = createRoot(row);
  roots.push(root);
  await act(async () =>
    root.render(
      <OpenedBody
        content={content}
        selection={{ kind: "item", id: content.subject?.id ?? "" }}
        origin="today"
        onClose={() => {}}
      />,
    ),
  );
  return row;
}

const all = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)];
const buttonNamed = (name: string | RegExp) => {
  const found = all("button").find((button) => {
    const label = button.getAttribute("aria-label") ?? button.textContent ?? "";
    return typeof name === "string" ? label === name : name.test(label);
  });
  if (!found) throw new Error(`No button ${name}`);
  return found;
};
const click = (element: HTMLElement) => act(async () => element.click());
/** Opens the thread title's own menu and finds one of its items. */
const titleItem = async (name: string) => {
  await click(buttonNamed(/^Thread actions for /));
  const item = [
    ...document.querySelectorAll<HTMLElement>(".thread-title-menu [role=menuitem]"),
  ].find(({ textContent }) => textContent?.startsWith(name));
  if (!item) throw new Error(`No ${name} in the title menu`);
  return item;
};
const askAbout = () =>
  (openedRow?.isConnected ? openedRow : container).querySelector<HTMLElement>(".ask-about");

async function type(text: string) {
  const area = container.querySelector("textarea");
  if (!area) throw new Error("No composer");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(area, text);
    area.setSelectionRange(text.length, text.length);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function askAndSend(text: string, before?: () => Promise<void>) {
  host.chips.set(PACKED.id, PACKED);
  await openRow(halted);
  await click(askAbout() as HTMLElement);
  await before?.();
  await type(text);
  await click(buttonNamed("Send"));
}

it("drafts one chip the host packed, scoped to the row's fork, and sends nothing", async () => {
  host.chips.set(PACKED.id, PACKED);
  await openRow(halted);
  await click(askAbout() as HTMLElement);

  expect(window.location.hash).toBe("#thread/new");
  expect(host.sent("thread.chip").map(({ payload }) => payload)).toEqual([{ id: PACKED.id }]);
  expect(host.sent("thread.start")).toEqual([]);
  expect(host.sent("thread.send")).toEqual([]);
  expect(buttonNamed("What do you want to do in indexer, change")).toBeDefined();
  const chips = all(".thread-chip > button[aria-expanded]");
  expect(chips.map((chip) => chip.textContent)).toEqual([`${halted.title} · trimmed`]);
  await click(chips[0] as HTMLElement);
  expect(container.querySelector(".thread-chip-preview")?.textContent).toBe(
    PACKED.attachment.content,
  );
});

it("shows the host's refusal in the draft and drafts no chip", async () => {
  await openRow(halted);
  await click(askAbout() as HTMLElement);
  expect(container.querySelector(".thread-notice")?.textContent).toBe("No sweep has been saved.");
  expect(all(".thread-chip > button[aria-expanded]")).toEqual([]);
});

it("offers no Ask about this on a row with no fork", async () => {
  const row = await openRow(blocker);
  expect(row.querySelector(".ask-about")).toBeNull();
});

const picker = () =>
  document.querySelector<HTMLElement>('[role="dialog"][aria-label="Choose where to ask"]');
const pickerRows = () =>
  [...(picker()?.querySelectorAll<HTMLElement>(".scope-picker-label") ?? [])].map(
    (row) => row.textContent,
  );
const scopeOf = (row: Element | null | undefined) =>
  row?.querySelector(".scope-picker-label")?.textContent;
const newKey = () =>
  act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "n", ctrlKey: true, bubbles: true }));
  });
const pickerKey = (key: string) =>
  act(async () => {
    picker()
      ?.querySelector("input")
      ?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
async function filterPicker(text: string) {
  const field = picker()?.querySelector("input");
  if (!field) throw new Error("No picker");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const heading = () => container.querySelector(".thread-draft-heading")?.textContent;
const services = [
  "partition",
  "entitlements",
  "legal",
  "schema",
  "file",
  "storage",
  "indexer",
  "search",
  "workflow",
  "indexer-queue",
  "unit",
  "crs-catalog",
  "crs-conversion",
];

it("opens the scope picker over the page from ⌘N and the compose icon, in sidebar order, and ↵ opens the draft", async () => {
  for (const id of readPins()) if (services.includes(id)) unpin(id);
  pin("search");
  pin("legal");
  expect(all("[data-thread-row='new']")).toEqual([]);
  expect(all("#app-sidebar button").some((button) => button.textContent === "New thread")).toBe(
    false,
  );
  await newKey();
  expect(window.location.hash).toBe("#today");
  expect(pickerRows()).toEqual([
    "All services",
    "Stack",
    "Template",
    "search",
    "legal",
    ...services.filter((service) => !["search", "legal"].includes(service)),
  ]);
  expect(
    [...(picker()?.querySelectorAll("li[data-divider]") ?? [])].map(
      (li) => li.querySelector(".scope-picker-label")?.textContent,
    ),
  ).toEqual(["search", "partition"]);
  expect(picker()?.textContent).not.toMatch(/Program|Azure\//);

  await filterPicker("ind");
  expect(pickerRows()).toEqual(["indexer", "indexer-queue"]);
  await pickerKey("ArrowDown");
  await pickerKey("Enter");
  expect(picker()).toBeNull();
  expect(window.location.hash).toBe("#thread/new");
  expect(heading()).toBe("What do you want to do in indexer-queue ▾");
  expect(document.activeElement).toBe(container.querySelector("textarea"));
  expect(container.querySelector(".thread-lands-in-chip")?.textContent).toBe("Lands in Asking▾");
  expect(document.body.textContent).not.toMatch(/\bclone\b/i);
  expect(host.sent("thread.start")).toEqual([]);

  window.location.hash = "#upstream";
  await act(async () => window.dispatchEvent(new HashChangeEvent("hashchange")));
  const compose = buttonNamed("New thread");
  expect(compose.getAttribute("title")).toBe("New thread Ctrl+N");
  await click(compose);
  expect(window.location.hash).toBe("#upstream");
  expect(pickerRows()[3]).toBe("search");
  await pickerKey("Escape");
  expect(picker()).toBeNull();
  expect(window.location.hash).toBe("#upstream");
});

it("starts an All services thread from the picker's first row, a Program thread with no service", async () => {
  await newKey();
  expect(scopeOf(picker()?.querySelector("[data-highlighted]"))).toBe("All services");
  expect(picker()?.querySelector("[aria-current]")).toBeNull();
  await pickerKey("ArrowDown");
  expect(scopeOf(picker()?.querySelector("[data-highlighted]"))).toBe("Stack");
  await pickerKey("ArrowUp");
  await pickerKey("Enter");
  expect(window.location.hash).toBe("#thread/new");
  expect(heading()).toBe("What do you want to do in All services ▾");
  expect(buttonNamed("What do you want to do in All services, change")).not.toBeNull();
  await type("Which template PRs still need my approval?");
  await click(buttonNamed("Send"));
  expect(host.sent("thread.start").map(({ payload }) => payload)).toEqual([
    expect.objectContaining({ scope: "program" }),
  ]);
  expect(host.sent("thread.start")[0]?.payload).not.toHaveProperty("startedOn");

  await click(buttonNamed("New thread"));
  await filterPicker("services");
  expect(pickerRows()).toEqual(["All services"]);
});

it("closes the scope picker when Find opens, and Find when the picker opens", async () => {
  await newKey();
  expect(picker()).not.toBeNull();
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
  });
  expect(document.querySelector('[role="dialog"][aria-label="Find or ask"]')).not.toBeNull();
  expect(picker()).toBeNull();
  await newKey();
  expect(picker()).not.toBeNull();
  expect(document.querySelector('[role="dialog"][aria-label="Find or ask"]')).toBeNull();
});

it("starts from a service's Ask, and ⌘N in the draft moves its scope and keeps the words", async () => {
  window.location.hash = "#service/partition";
  await act(async () => window.dispatchEvent(new HashChangeEvent("hashchange")));
  const ask = buttonNamed("New thread in partition");
  expect(ask.getAttribute("title")).toBe("New thread in partition");
  await click(ask);
  expect(window.location.hash).toBe("#thread/new");
  expect(heading()).toBe("What do you want to do in partition ▾");
  expect(container.querySelector(".thread-crumb")?.textContent).toBe("partition");
  expect(document.activeElement).toBe(container.querySelector("textarea"));
  await type("Why did the last sync stop?");

  await newKey();
  const current = picker()?.querySelector("[data-highlighted]");
  expect(scopeOf(current)).toBe("partition");
  expect(current?.getAttribute("aria-current")).toBe("true");
  await pickerKey("ArrowDown");
  await pickerKey("Enter");
  expect(heading()).toBe("What do you want to do in entitlements ▾");
  expect(container.querySelector("textarea")?.value).toBe("Why did the last sync stop?");
  await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(document.activeElement).toBe(container.querySelector("textarea"));

  await click(buttonNamed("What do you want to do in entitlements, change"));
  expect(scopeOf(picker()?.querySelector("[data-highlighted]"))).toBe("entitlements");
  await pickerKey("Escape");
  expect(heading()).toBe("What do you want to do in entitlements ▾");
  expect(container.querySelector("textarea")?.value).toBe("Why did the last sync stop?");
});

it("keeps the current scope in view when the picker's list scrolls", async () => {
  const seen: string[] = [];
  const scroll = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function (this: Element) {
    seen.push(scopeOf(this) ?? "");
  };
  try {
    window.location.hash = "#service/crs-conversion";
    await act(async () => window.dispatchEvent(new HashChangeEvent("hashchange")));
    await click(buttonNamed("New thread in crs-conversion"));
    await click(buttonNamed("What do you want to do in crs-conversion, change"));
    expect(seen.at(-1)).toBe("crs-conversion");
  } finally {
    Element.prototype.scrollIntoView = scroll;
  }
});

it("goes Back from a sent draft to the page it started on, with no picker", async () => {
  window.location.hash = "#service/partition";
  await act(async () => window.dispatchEvent(new HashChangeEvent("hashchange")));
  await click(buttonNamed("New thread in partition"));
  await type("Why did the last sync stop?");
  await click(buttonNamed("Send"));
  expect(window.location.hash).toBe("#thread/t1");

  await act(async () => {
    goBack();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(window.location.hash).toBe("#service/partition");
  expect(picker()).toBeNull();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(window.location.hash).toBe("#service/partition");
});

it("keeps the page an operator left the draft for when the thread starts late", async () => {
  host.silent.add("thread.start");
  window.location.hash = "#service/partition";
  await act(async () => window.dispatchEvent(new HashChangeEvent("hashchange")));
  await click(buttonNamed("New thread in partition"));
  await type("Why did the last sync stop?");
  await click(buttonNamed("Send"));
  window.location.hash = "#upstream";
  await act(async () => window.dispatchEvent(new HashChangeEvent("hashchange")));
  const [start] = host.sent("thread.start");
  await act(async () =>
    threadStore.getState().receive(
      hostMessage({
        version: PROTOCOL_VERSION,
        id: start?.id,
        kind: "response",
        type: "thread.started",
        payload: { threadId: "t9", landsIn: { target: "asking" }, thread: summary("t9") },
      }),
    ),
  );
  expect(window.location.hash).toBe("#thread/t9");
  await act(async () => {
    goBack();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(window.location.hash).toBe("#upstream");
});

it("sends a late-started thread its words, and leaves a newer draft and its words alone", async () => {
  host.silent.add("thread.start");
  window.location.hash = "#service/partition";
  await act(async () => window.dispatchEvent(new HashChangeEvent("hashchange")));
  await click(buttonNamed("New thread in partition"));
  await type("Why did the last sync stop?");
  await click(buttonNamed("Send"));
  window.location.hash = "#service/entitlements";
  await act(async () => window.dispatchEvent(new HashChangeEvent("hashchange")));
  await click(buttonNamed("New thread in entitlements"));
  await type("A second question");
  const [start] = host.sent("thread.start");
  await act(async () =>
    threadStore.getState().receive(
      hostMessage({
        version: PROTOCOL_VERSION,
        id: start?.id,
        kind: "response",
        type: "thread.started",
        payload: { threadId: "t9", landsIn: { target: "asking" }, thread: summary("t9") },
      }),
    ),
  );
  expect(host.sent("thread.send").map(({ payload }) => payload)).toEqual([
    { threadId: "t9", message: { prompt: "Why did the last sync stop?" } },
  ]);
  expect(window.location.hash).toBe("#thread/new");
  expect(threadStore.getState().draft?.scope).toBe("entitlements");
  expect(container.querySelector("textarea")?.value).toBe("A second question");
});

it("leaves a draft route with no draft for the fallback, without a picker", async () => {
  window.location.hash = "#thread/new";
  await act(async () => window.dispatchEvent(new HashChangeEvent("hashchange")));
  expect(window.location.hash).toBe("#today");
  expect(picker()).toBeNull();
});

it("sends a chip with no words as the fixed sentence, titled by its row", async () => {
  host.chips.set(PACKED.id, PACKED);
  await openRow(halted);
  await click(askAbout() as HTMLElement);
  expect(container.querySelector("textarea")?.getAttribute("placeholder")).toBe(CHIP_ONLY_PROMPT);
  await click(buttonNamed("Send"));
  expect(host.sent("thread.start").map(({ payload }) => payload)).toEqual([
    { scope: "indexer", title: halted.title, subject: PACKED.id },
  ]);
  expect(host.sent("thread.send").map(({ payload }) => payload)).toEqual([
    { threadId: "t1", message: { prompt: CHIP_ONLY_PROMPT, attachments: [PACKED.attachment] } },
  ]);
});

it("starts a thread from the row through the routes, and the row then opens that thread", async () => {
  await askAndSend("Why is the sync halted?");

  expect(host.sent("thread.start").map(({ payload }) => payload)).toEqual([
    { scope: "indexer", title: "Why is the sync halted?", subject: PACKED.id },
  ]);
  expect(host.sent("thread.send").map(({ payload }) => payload)).toEqual([
    {
      threadId: "t1",
      message: { prompt: "Why is the sync halted?", attachments: [PACKED.attachment] },
    },
  ]);
  expect(window.location.hash).toBe("#thread/t1");
  expect(threadStore.getState().draft).toBeNull();

  window.location.hash = "#today";
  await act(async () => window.dispatchEvent(new HashChangeEvent("hashchange")));
  const owned = askAbout();
  expect(owned?.textContent).toBe("✦Why is the sync halted? · Working");
  await click(owned as HTMLElement);
  expect(window.location.hash).toBe("#thread/t1");
});

it("sends the whole prompt for the title, so the host redacts it before any cut", async () => {
  const token = ["gh", "p_", "QZ".repeat(18)].join("");
  const prompt = `${"word ".repeat(12)}${token} then more words`;
  await askAndSend(prompt);
  expect(host.sent("thread.start")[0]?.payload).toMatchObject({ title: prompt });
});

it("opens a rollout's thread from the sweep alone, from its row, the Template tab and ⌘K, reopened or started again", async () => {
  const sha = "7d269b57e9b114711a7de9d0052b5ae4fd261e97";
  const next = "9a8b7c6d5e4f30211203f4e5d6c7b8a9f0e1d2c3";
  const row = () =>
    container.querySelector<HTMLElement>('#app-sidebar [data-sidebar-row="rollout"]');
  const sub = () => row()?.querySelector(".sidebar-thread-sub")?.textContent;
  const opened = () => host.sent("thread.rollout").map(({ payload }) => payload);
  const progress = (merged: number, extra: Partial<RolloutProgress> = {}): RolloutProgress => ({
    total: 13,
    merged,
    review: 0,
    merge: 0,
    stopped: 0,
    done: false,
    ...extra,
  });
  const sweep = (
    edit: (
      projection: NonNullable<Extract<PlaceVisual, { kind: "rollout" }>["projection"]>,
    ) => void,
  ) => {
    const body = structuredClone(watchStore.getState().snapshot?.body);
    const visual = body?.briefing.places?.find(({ place }) => place === "engineering")?.visual;
    if (!body || visual?.kind !== "rollout" || !visual.projection) throw new Error("No rollout");
    edit(visual.projection);
    return act(async () => watchStore.setState({ snapshot: { cursor: body.cursor, body } }));
  };
  const phase = (state: "ready" | "rolling" | "stopped" | "current", proved?: RolloutProgress) =>
    sweep((projection) => {
      projection.status = { state };
      if (proved) projection.progress = proved;
      else delete projection.progress;
    });
  const goTo = async (title: string) => {
    await go("#today");
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }),
      );
    });
    const item = [
      ...(find()?.querySelectorAll<HTMLElement>("[data-group='go-to'] [role='option']") ?? []),
    ].find((option) => option.textContent?.startsWith(title));
    if (!item) throw new Error(`No ${title} in ⌘K`);
    await click(item);
  };

  // A rollout no card started, with no thread yet, its forks not all read.
  expect(host.sent("thread.start")).toHaveLength(0);
  expect(row()?.querySelector(".sidebar-row-label")?.textContent).toBe("Rollout 7d269b5");
  expect(sub()).toBe("Not read · 0+ of 13 merged");
  await act(async () =>
    row()?.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 8 }),
    ),
  );
  const unpin = [
    ...document.querySelectorAll<HTMLElement>('[data-sidebar-menu="rollout"] [role="menuitem"]'),
  ].find((item) => item.textContent === "Unpin");
  await click(unpin as HTMLElement);
  expect(row()).toBeNull();

  await goTo("Rollout 7d269b5");
  expect(opened()).toEqual([{ sha }]);
  expect(window.location.hash).toBe("#thread/r1");
  expect(row()?.getAttribute("aria-current")).toBe("page");
  expect(container.querySelector('#app-sidebar [data-thread-row="r1"]')).toBeNull();

  // Settled mid-rollout: the quiet unpinned row leaves, but the Template link starts fresh.
  host.statuses.set("r1", "Settled");
  await act(async () => host.relist());
  await go("#today");
  expect(row()).toBeNull();
  await go("#today/template");
  await click(container.querySelector<HTMLElement>(".template-thread-link") as HTMLElement);
  expect(window.location.hash).toBe("#thread/r2");
  expect(host.statuses.get("r1")).toBe("Settled");
  await go("#today");
  await click(row() as HTMLElement);
  expect(window.location.hash).toBe("#thread/r2");

  // Deleted: a hidden rollout is still reachable from ⌘K and starts a new thread.
  const summary = threadStore.getState().threads?.find(({ id }) => id === "r2");
  if (!summary) throw new Error("No rollout thread");
  await act(async () => threadStore.getState().remove(summary));
  await goTo("Rollout 7d269b5");
  expect(window.location.hash).toBe("#thread/r3");
  expect(opened()).toEqual([{ sha }, { sha }, { sha }, { sha }]);
  expect(host.sent("thread.start")).toHaveLength(0);

  for (const state of ["ready", "rolling", "stopped"] as const) {
    await phase(
      state,
      progress(state === "ready" ? 0 : 2, { stopped: state === "stopped" ? 1 : 0 }),
    );
    expect(row()?.querySelector(".sidebar-row-label")?.textContent, state).toBe("Rollout 7d269b5");
  }
  expect(sub()).toBe("2 of 13 merged · 1 stopped");

  // A sweep that proves no rollout keeps the last proved one, as Not read.
  host.commits.push({
    sha,
    label: "7d269b5",
    provedAt: "2026-12-19T10:00:00.000Z",
    progress: progress(2),
  });
  await act(async () => host.relist());
  await sweep((projection) => {
    projection.status = { state: "not-read" };
    delete projection.progress;
    delete projection.target;
  });
  expect(row()?.querySelector(".sidebar-row-label")?.textContent).toBe("Rollout 7d269b5");
  expect(sub()).toBe("Not read · 2 of 13 merged");

  // A current status without the rollout model's done is not done.
  await sweep((projection) => {
    projection.target = { sha, label: "7d269b5" };
  });
  await phase("current");
  expect(sub()).toBe("Not read · 2 of 13 merged");

  // Done: the row leaves, the Template tab drops its link, and ⌘K still opens the thread.
  await phase("current", progress(13, { done: true }));
  expect(row()).toBeNull();
  expect(container.querySelector('#app-sidebar [data-thread-row="r3"]')).not.toBeNull();
  await go("#today/template");
  expect(container.querySelector(".template-thread-link")).toBeNull();
  await goTo("Rollout 7d269b5");
  expect(window.location.hash).toBe("#thread/r3");
  expect(opened()).toHaveLength(5);

  // The target moves on and the done rollout's thread is deleted: ⌘K still opens it by commit.
  const done = threadStore.getState().threads?.find(({ id }) => id === "r3");
  if (!done) throw new Error("No done rollout thread");
  await act(async () => threadStore.getState().remove(done));
  await sweep((projection) => {
    projection.target = { sha: next, label: "9a8b7c6" };
    projection.status = { state: "ready" };
    projection.progress = progress(0);
  });
  expect(row()?.querySelector(".sidebar-row-label")?.textContent).toBe("Rollout 9a8b7c6");
  await goTo("Rollout 7d269b5");
  expect(opened().at(-1)).toEqual({ sha });
  expect(window.location.hash).toBe("#thread/r4");
});

it("keeps an old rollout in ⌘K: from its thread when the host lists none, and by a commit prefix past the newest twenty", async () => {
  const followed = "0b".padEnd(40, "4");
  const archived = "0a".padEnd(40, "1");
  const options = () => [
    ...(find()?.querySelectorAll<HTMLElement>("[data-group='go-to'] [role='option']") ?? []),
  ];
  const openFind = () =>
    act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }),
      );
    });
  const typeFind = async (text: string) => {
    const field = find()?.querySelector<HTMLInputElement>("input");
    if (!field) throw new Error("Find is closed");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, text);
      field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
    });
  };
  const pick = async (title: string) => {
    const option = options().find((item) => item.textContent?.startsWith(title));
    if (!option) throw new Error(`No ${title} in ⌘K`);
    await click(option);
  };

  host.addThread(
    "old",
    {
      scope: "template",
      title: "Rollout 0b44444",
      rollout: followed,
      landsIn: { target: "asking" },
    },
    "Settled",
  );
  await act(async () => host.relist());
  expect(threadStore.getState().rolloutCommits).toEqual([]);
  await openFind();
  await pick("Rollout 0b44444");
  expect(host.sent("thread.rollout").at(-1)?.payload).toEqual({ sha: followed });
  expect(window.location.hash).toBe("#thread/r1");
  expect(host.statuses.get("old")).toBe("Settled");

  host.archive.push({
    sha: archived,
    label: "0a11111",
    provedAt: "2026-01-01T00:00:00.000Z",
    progress: { total: 13, merged: 13, review: 0, merge: 0, stopped: 0, done: true },
  });
  await go("#today");
  await openFind();
  await typeFind("rollout 0a1");
  expect(host.sent("thread.rollout.search")).toEqual([]);
  expect(options().some((item) => item.textContent?.startsWith("Rollout 0a11111"))).toBe(false);
  await typeFind("rollout 0a11");
  expect(host.sent("thread.rollout.search").map(({ payload }) => payload)).toEqual([
    { prefix: "0a11" },
  ]);
  await pick("Rollout 0a11111");
  expect(host.sent("thread.rollout").at(-1)?.payload).toEqual({ sha: archived });
  expect(window.location.hash).toBe("#thread/r2");
});

it("keeps a rollout the window was told of when a later list holds only another", async () => {
  const older = "0d".padEnd(40, "7");
  const newer = "0e".padEnd(40, "8");
  const proof = (sha: string, provedAt: string): RolloutCommit => ({
    sha,
    label: sha.slice(0, 7),
    provedAt,
    progress: { total: 13, merged: 13, review: 0, merge: 0, stopped: 0, done: true },
  });
  host.commits.push(proof(older, "2026-12-01T00:00:00.000Z"));
  await act(async () => host.relist());
  host.commits.splice(0, host.commits.length, proof(newer, "2026-12-10T00:00:00.000Z"));
  await act(async () => host.relist());
  expect(threadStore.getState().rolloutCommits.map(({ sha }) => sha)).toEqual([newer, older]);
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
  });
  const option = [
    ...(find()?.querySelectorAll<HTMLElement>("[data-group='go-to'] [role='option']") ?? []),
  ].find((item) => item.textContent?.startsWith("Rollout 0d77777"));
  if (!option) throw new Error("No Rollout 0d77777 in ⌘K");
  await click(option);
  expect(host.sent("thread.rollout").at(-1)?.payload).toEqual({ sha: older });
});

it("keeps Settle and its shortcut off while the thread's rollout is open, Held included", async () => {
  await askAndSend("Why is the sync halted?");
  host.statuses.set("t1", "Open");
  await act(async () => host.relist());
  const rollout = (open: boolean) =>
    act(async () =>
      threadStore.setState(({ rollouts }) => ({
        rollouts: {
          ...rollouts,
          t1: {
            threadId: "t1",
            boards: [],
            merge: false,
            sync: false,
            phase: {
              commit: "3fa9c21".padEnd(40, "0"),
              phaseId: "p1",
              chip: open ? "Held" : "Ended",
              count: { green: 0, taking: 2, notRead: 0 },
              read: {},
              sidebar: open ? "Held · storage" : "Ended",
              ...(open ? { open } : {}),
              rows: {},
            },
          },
        },
      })),
    );
  await rollout(true);
  const settle = await titleItem("Settle");
  expect(settle.getAttribute("aria-disabled")).toBe("true");
  expect(settle.title).toBe("End the rollout to settle it");
  const mac = /Mac|iPhone|iPad/u.test(navigator.userAgent);
  const shortcut = () =>
    act(async () =>
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "s",
          shiftKey: true,
          metaKey: mac,
          ctrlKey: !mac,
          bubbles: true,
        }),
      ),
    );
  await shortcut();
  expect(host.sent("thread.settle")).toEqual([]);
  await rollout(false);
  await shortcut();
  expect(host.sent("thread.settle")).toHaveLength(1);
});

it("settles with Undo, keeps settled threads in the footer, and nests below a pinned service", async () => {
  await askAndSend("Why is the sync halted?");
  host.statuses.set("t1", "Waiting on you");
  await act(async () => host.relist());
  const group = (name: string) =>
    all(`#app-sidebar [aria-label="${name}"] [data-thread-row]`).map(
      (row) => row.dataset.threadRow,
    );
  expect(group("Services")).toEqual(["t1"]);
  expect(all("#app-sidebar .sidebar-thread-settle")).toEqual([]);

  host.statuses.set("t1", "Open");
  await act(async () => host.relist());
  expect(group("Services")).toEqual(["t1"]);
  await click(await titleItem("Settle"));
  expect(threadStore.getState().undo?.id).toBe("t1");
  expect(group("Settled threads")).toEqual([]);
  await click(buttonNamed(/^Settled 1/));
  expect(group("Settled threads")).toEqual(["t1"]);

  await click(buttonNamed("Undo"));
  expect(host.sent("thread.unsettle").at(-1)?.payload).toEqual({
    threadId: "t1",
    restore: true,
  });
  expect(group("Settled threads")).toEqual([]);
  expect(group("Services")).toEqual(["t1"]);
  expect(group("Other threads")).toEqual([]);
  await act(async () => pin("indexer"));
  expect(group("Other threads")).toEqual([]);
  expect(all('#app-sidebar [data-nested] [data-thread-row="t1"]')).toHaveLength(1);
});

describe("deleting a done thread", () => {
  const rows = (name: string) =>
    all(`#app-sidebar [aria-label="${name}"] [data-thread-row]`).map(
      (row) => row.dataset.threadRow,
    );
  const menu = async (id: string) => {
    await act(async () =>
      container
        .querySelector(`[data-thread-row="${id}"]`)
        ?.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 8 }),
        ),
    );
    return [
      ...document.querySelectorAll<HTMLElement>(`[data-thread-menu="${id}"] [role="menuitem"]`),
    ];
  };
  const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
  const answer = async (label: string) => {
    const button = [...(dialog()?.querySelectorAll("button") ?? [])].find(
      ({ textContent }) => textContent === label,
    );
    if (!button) throw new Error(`No ${label}`);
    await click(button);
  };
  const ask = async (id: string) => {
    const item = (await menu(id)).find(({ textContent }) => textContent === "Delete");
    if (!item) throw new Error("No Delete");
    await click(item);
  };
  const landed = {
    scope: "indexer",
    title: "Landed",
    landsIn: {
      target: "fork-main" as const,
      branch: "spi/landed",
      baseRef: "refs/remotes/origin/main",
      worktree: "/worktrees/landed",
      head: "a".repeat(40),
    },
  };

  beforeEach(async () => {
    host.addThread("open", { scope: "legal", title: "Still open" }, "Open");
    host.addThread("gone", landed, "Settled");
    host.addThread("other", { scope: "storage", title: "Other" }, "Settled");
    await act(async () => {
      host.relist();
      window.location.hash = "#thread/gone";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await click(buttonNamed(/^Settled 2/));
  });

  it("asks first, sends nothing on Cancel, and is offered on settled rows only", async () => {
    expect((await menu("open")).map(({ textContent }) => textContent)).toEqual(["Open", "Settle"]);
    await ask("gone");
    expect(dialog()?.textContent).toContain("Landed");
    expect(dialog()?.textContent).toContain("spi/landed");
    await answer("Cancel");
    expect(dialog()).toBeNull();
    expect(host.sent("thread.delete")).toEqual([]);
    expect(rows("Settled threads")).toEqual(["gone", "other"]);
  });

  it("forgets the thread for good and moves off its page", async () => {
    await ask("gone");
    await answer("Delete");
    expect(host.sent("thread.delete").map(({ payload }) => payload)).toEqual([
      { threadId: "gone" },
    ]);
    expect(window.location.hash).toBe("#thread/open");
    expect(rows("Settled threads")).toEqual(["other"]);
    expect(buttonNamed(/^Settled 1/)).toBeTruthy();

    // A list and an event the host sent before it deleted the thread.
    await act(async () => {
      host.addThread("gone", landed, "Settled");
      host.relist();
      host.events("gone", [
        { threadId: "gone", sequence: 9, at: 1, type: "thread.seen", seenSequence: 8 },
      ]);
    });
    expect(rows("Settled threads")).toEqual(["other"]);
    expect(Object.keys(threadStore.getState().events)).not.toContain("gone");

    const subscribed = host.sent("thread.subscribe").length;
    await act(async () => {
      threadStore.getState().open("gone");
      host.hello();
    });
    expect(
      host
        .sent("thread.subscribe")
        .slice(subscribed)
        .map(({ payload }) => payload),
    ).not.toContainEqual(expect.objectContaining({ threadId: "gone" }));
  });

  it("forgets a thread on its journal's delete, before the host answers", async () => {
    host.silent.add("thread.delete");
    await ask("gone");
    await answer("Delete");
    expect(rows("Settled threads")).toEqual(["gone", "other"]);
    await act(async () =>
      host.events("gone", [{ threadId: "gone", sequence: 9, at: 1, type: "thread.deleted" }]),
    );
    expect(rows("Settled threads")).toEqual(["other"]);
    await act(async () => {
      window.location.hash = "#today";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
      host.replyToLatest("thread.delete", { threadId: "gone", deleted: true });
    });
    expect(window.location.hash).toBe("#today");
  });

  it("chooses where to go from the list read after the delete", async () => {
    host.addThread("second", { scope: "legal", title: "Also open" }, "Open");
    await act(async () => host.relist());
    host.silent.add("thread.delete");
    await ask("gone");
    await answer("Delete");
    host.statuses.set("open", "Settled");
    host.addThread("gone", landed, "Settled");
    await act(async () => host.replyToLatest("thread.delete", { threadId: "gone", deleted: true }));
    expect(window.location.hash).toBe("#thread/second");
  });

  it.each(["refused", "lost with its host"])(
    "goes to Today when the list read after the delete is %s",
    async (how) => {
      if (how === "refused") host.failing.add("threads.list");
      else host.silent.add("threads.list");
      await ask("gone");
      await answer("Delete");
      if (how !== "refused") {
        expect(window.location.hash).toBe("#thread/gone");
        await act(async () => host.unavailable("The host stopped."));
      }
      expect(window.location.hash).toBe("#today");
    },
  );

  it("is not sent to Today by a list read that is not the delete's own", async () => {
    host.silent.add("threads.list");
    await act(async () => {
      threadStore.getState().unsettle("other");
    });
    const earlier = host.sent("threads.list").at(-1);
    await ask("gone");
    await answer("Delete");
    const own = host.sent("threads.list").at(-1);
    expect(own?.id).not.toBe(earlier?.id);
    await act(async () => host.fail(earlier?.id ?? ""));
    expect(window.location.hash).toBe("#thread/gone");
    await act(async () => host.relist(own?.id));
    expect(window.location.hash).toBe("#thread/open");
  });

  it("leaves an Undo on offer when a delete is refused", async () => {
    const settle = (await menu("open")).find(({ textContent }) =>
      textContent?.startsWith("Settle"),
    );
    if (!settle) throw new Error("No Settle");
    await click(settle);
    expect(threadStore.getState().undo?.id).toBe("open");
    host.failing.add("thread.delete");
    await ask("other");
    await answer("Delete");
    expect(threadStore.getState().undo?.id).toBe("open");
    expect(threadStore.getState().refused?.reason).toContain("Not deleted: Other.");
  });

  it("keeps the row and says why when the host refuses", async () => {
    host.failing.add("thread.delete");
    await ask("other");
    await answer("Delete");
    expect(rows("Settled threads")).toEqual(["gone", "other"]);
    expect(document.querySelector(".settle-toast")?.textContent).toBe(
      "Not deleted: Other. Host request failed",
    );
    expect(window.location.hash).toBe("#thread/gone");
  });
});

it.each<[string, Request["type"], string | RegExp, string]>([
  ["Settle", "thread.settle", "Settle Still open", "Not settled: Still open."],
  ["Reopen", "thread.unsettle", "Reopen Landed", "Not reopened: Landed."],
  ["Undo", "thread.unsettle", "Undo", "Not reopened: Landed."],
  ["rollout link", "thread.rollout", "Rollout 7d269b5 ›", "Not opened: Rollout 7d269b5."],
])(
  "says at the window's bottom left why a refused %s did nothing",
  async (_, type, name, words) => {
    host.addThread("open", { scope: "legal", title: "Still open" }, "Open");
    host.addThread("done", { scope: "legal", title: "Landed" }, "Settled");
    await act(async () => {
      host.relist();
      threadStore.setState({ undo: { id: "done", title: "Landed" } });
    });
    await go("#today/template");
    await click(buttonNamed(/^Settled 1/));
    host.failing.add(type);
    await click(buttonNamed(name));
    expect(document.querySelector(".settle-toast")?.textContent).toBe(
      `${words} Host request failed`,
    );
    expect(threadStore.getState().undo?.id).toBe("done");
    expect(window.location.hash).toBe("#today/template");
  },
);

it("shows the same refusal for its full time from the last press", async () => {
  host.addThread("open", { scope: "legal", title: "Still open" }, "Open");
  await act(async () => host.relist());
  host.failing.add("thread.settle");
  const toast = () => document.querySelector(".settle-toast")?.textContent;
  const pass = (ms: number) => act(async () => vi.advanceTimersByTime(ms));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await click(buttonNamed("Settle Still open"));
    await pass(5000);
    await click(buttonNamed("Settle Still open"));
    await pass(5999);
    expect(toast()).toBe("Not settled: Still open. Host request failed");
    await pass(1);
    expect(toast()).toBe("");
  } finally {
    vi.useRealTimers();
  }
});

it("says a refused Settle in the open thread's own title menu in that thread", async () => {
  host.addThread("open", { scope: "legal", title: "Still open" }, "Open");
  await act(async () => host.relist());
  await go("#thread/open");
  host.failing.add("thread.settle");
  await click(await titleItem("Settle"));
  expect(notice()).toBe("Host request failed");
  expect(document.querySelector(".settle-toast")?.textContent).toBe("");
});

it("chooses from the refreshed list after settling and does not override newer navigation", async () => {
  host.addThread("t1", { scope: "indexer", title: "First" }, "Open");
  host.addThread("t2", { scope: "storage", title: "Second" }, "Open");
  host.addThread("t3", { scope: "legal", title: "Third" }, "Open");
  await act(async () => {
    host.relist();
    window.location.hash = "#thread/t1";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  host.silent.add("thread.settle");
  await click(await titleItem("Settle"));
  host.statuses.set("t1", "Settled");
  host.statuses.set("t2", "Settled");
  await act(async () => host.replyToLatest("thread.settle", { threadId: "t1" }));
  expect(window.location.hash).toBe("#thread/t3");

  host.silent.add("thread.settle");
  const mac = /Mac|iPhone|iPad/u.test(navigator.userAgent);
  await act(async () =>
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "s",
        shiftKey: true,
        metaKey: mac,
        ctrlKey: !mac,
        bubbles: true,
      }),
    ),
  );
  await act(async () => {
    host.statuses.set("t3", "Settled");
    window.location.hash = "#today";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    host.replyToLatest("thread.settle", { threadId: "t3" });
  });
  expect(window.location.hash).toBe("#today");
  await act(async () => {
    window.location.hash = "#thread/t3";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  await act(async () =>
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "s",
        shiftKey: true,
        metaKey: mac,
        ctrlKey: !mac,
        bubbles: true,
      }),
    ),
  );
  expect(host.sent("thread.unsettle").at(-1)?.payload).toEqual({ threadId: "t3" });
});

it.each(["Working", "Waiting on you"] as const)(
  "does not offer Settle on a %s thread",
  async (status) => {
    host.addThread("busy", { scope: "program", title: "Busy" }, status);
    await act(async () => host.relist());
    const row = container.querySelector<HTMLElement>('[data-thread-row="busy"]');
    await act(async () =>
      row?.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 8 }),
      ),
    );
    expect(
      [
        ...document.querySelectorAll<HTMLElement>('[data-thread-menu="busy"] [role="menuitem"]'),
      ].map(({ textContent }) => textContent),
    ).toEqual(["Open"]);
    await act(async () => {
      window.location.hash = "#thread/busy";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect((await titleItem("Settle")).getAttribute("aria-disabled")).toBe("true");
  },
);

it("reports the largest thread sequence already observed by the window", () => {
  const base = { threadId: "t1", at: 1 };
  threadStore.setState({
    threads: [
      {
        id: "t1",
        thread: { scope: "indexer" },
        status: "Open",
        sequence: 3,
        updatedAt: 1,
        activeAt: 1,
        settledAt: null,
        unread: false,
      },
    ],
    events: {
      t1: [
        { ...base, sequence: 5, type: "thread.seen", seenSequence: 3 },
        { ...base, sequence: 6, type: "thread.settled", reason: "operator", settledAt: 1 },
      ],
    },
  });
  threadStore.getState().open("t1");
  expect(host.sent("thread.seen").at(-1)?.payload).toEqual({ threadId: "t1", sequence: 6 });
});

it("clears a host note when opened and refreshes unread state when another note arrives", async () => {
  host.addThread("rollout", { scope: "program", title: "Rollout 3fa9c21" }, "Open", {
    sequence: 7,
    unread: true,
  });
  await act(async () => host.relist());
  threadStore.getState().open("rollout");
  expect(host.sent("thread.seen").at(-1)?.payload).toEqual({ threadId: "rollout", sequence: 7 });

  const lists = host.sent("threads.list").length;
  await act(async () =>
    host.events("rollout", [
      {
        threadId: "rollout",
        sequence: 8,
        at: 1,
        type: "thread.note",
        kind: "done",
        text: "All 14 forks are green on 3fa9c21.",
      },
    ]),
  );
  expect(host.sent("threads.list")).toHaveLength(lists + 1);
});

it("sees an unread note once while its thread is on screen and leaves an off-screen note unread", async () => {
  host.addThread("rollout", { scope: "program", title: "Rollout 3fa9c21" }, "Open", {
    sequence: 1,
    unread: false,
  });
  await act(async () => host.relist());
  await go("#thread/rollout");
  const opened = host.sent("thread.seen").length;

  host.addThread("rollout", { scope: "program", title: "Rollout 3fa9c21" }, "Open", {
    sequence: 2,
    unread: true,
  });
  await act(async () =>
    host.events("rollout", [
      {
        threadId: "rollout",
        sequence: 2,
        at: 1,
        type: "thread.note",
        kind: "stop",
        text: "Storage stopped on CI.",
      },
    ]),
  );
  expect(host.sent("thread.seen")).toHaveLength(opened + 1);
  expect(host.sent("thread.seen").at(-1)?.payload).toEqual({
    threadId: "rollout",
    sequence: 2,
  });

  host.addThread("rollout", { scope: "program", title: "Rollout 3fa9c21" }, "Open", {
    sequence: 2,
    unread: false,
  });
  await act(async () => host.relist());
  expect(host.sent("thread.seen")).toHaveLength(opened + 1);

  await go("#today");
  host.addThread("rollout", { scope: "program", title: "Rollout 3fa9c21" }, "Open", {
    sequence: 3,
    unread: true,
  });
  await act(async () =>
    host.events("rollout", [
      {
        threadId: "rollout",
        sequence: 3,
        at: 2,
        type: "thread.note",
        kind: "done",
        text: "All 14 forks are green.",
      },
    ]),
  );
  expect(host.sent("thread.seen")).toHaveLength(opened + 1);
  expect(threadStore.getState().threads?.find(({ id }) => id === "rollout")?.unread).toBe(true);
});

it("keeps a phased rollout's note unread while the window lacks the focus, and sees it once back", async () => {
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  try {
    host.runPhases();
    host.failing.add("thread.phase.read");
    host.addThread(
      "rollout",
      { scope: "program", title: "Rollout 3fa9c21", rollout: "3fa9c21".padEnd(40, "0") },
      "Open",
      {
        sequence: 1,
        unread: false,
      },
    );
    await act(async () => host.relist());
    await go("#thread/rollout");
    const opened = host.sent("thread.seen").length;
    focus.mockReturnValue(false);
    host.addThread(
      "rollout",
      { scope: "program", title: "Rollout 3fa9c21", rollout: "3fa9c21".padEnd(40, "0") },
      "Open",
      {
        sequence: 2,
        unread: true,
      },
    );
    await act(async () =>
      host.events("rollout", [
        {
          threadId: "rollout",
          sequence: 2,
          at: 1,
          type: "thread.note",
          kind: "stop",
          text: "Storage stopped on CI.",
        },
      ]),
    );
    expect(host.sent("thread.seen")).toHaveLength(opened);
    expect(threadStore.getState().threads?.find(({ id }) => id === "rollout")?.unread).toBe(true);

    focus.mockReturnValue(true);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.sent("thread.seen").at(-1)?.payload).toEqual({ threadId: "rollout", sequence: 2 });
    const seen = host.sent("thread.seen").length;
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.sent("thread.seen")).toHaveLength(seen);
  } finally {
    focus.mockRestore();
  }
});

it("keeps an unreadable thread muted in place and does not open it", async () => {
  const thread: ThreadSummary = {
    id: "damaged",
    thread: { scope: "not known" },
    status: "Can't be read",
    sequence: 4,
    updatedAt: 1,
    activeAt: 1,
    settledAt: null,
    unread: false,
  };
  await act(async () => threadStore.setState({ threads: [thread] }));
  const row = all('[data-thread-row="damaged"]');
  expect(row).toHaveLength(0);
  const muted = container.querySelector<HTMLElement>(
    `#app-sidebar .thread-item[data-state="Can't be read"]`,
  );
  expect(
    (muted?.querySelector(".sidebar-thread-end") as HTMLElement | null)?.dataset.end,
  ).toBeUndefined();
  expect(muted?.textContent).toContain("Can't be read");
  expect(muted?.getAttribute("title")).toBe("damaged");
  expect(muted?.querySelector("button")?.getAttribute("aria-disabled")).toBe("true");
  await click(muted?.querySelector<HTMLElement>("button") as HTMLElement);
  expect(window.location.hash).toBe("#today");

  await act(async () =>
    muted
      ?.querySelector("button")
      ?.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 8 }),
      ),
  );
  const deleteItem = [
    ...document.querySelectorAll<HTMLElement>('[data-thread-menu="damaged"] [role="menuitem"]'),
  ].find(({ textContent }) => textContent === "Delete");
  expect(deleteItem).toBeTruthy();
  await click(deleteItem as HTMLElement);
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("Delete thread?");
});

it.each<
  [
    ThreadSummary["status"],
    ThreadSummary["lastOutcome"],
    boolean,
    string | undefined,
    string | undefined,
  ]
>([
  ["Working", "failed", true, "Working", "working"],
  ["Waiting on you", "failed", true, "Waiting", "waiting"],
  ["Open", "failed", true, "Failed", "failed"],
  ["Open", "completed", true, "Done", "unread"],
  ["Open", "completed", false, "Done", "age"],
  ["Open", "stopped", false, "Stopped", "age"],
  ["Open", "cancelled", false, "Stopped", "age"],
  ["Open", undefined, false, undefined, "age"],
  ["Settled", "failed", false, undefined, undefined],
  ["Settled", "completed", true, undefined, undefined],
  ["Can't be read", undefined, false, "Can't be read", undefined],
])("draws the thread state %s / %s / unread=%s", async (status, outcome, unread, word, end) => {
  const thread: ThreadSummary = {
    ...summary("claim"),
    status,
    ...(outcome ? { lastOutcome: outcome } : {}),
    unread,
  };
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  await act(async () =>
    root.render(
      <ThreadRow
        thread={thread}
        current={null}
        {...(status === "Settled" ? {} : { group: "today" })}
        onNavigate={() => {}}
      />,
    ),
  );
  expect(statusWord(thread)).toBe(word);
  expect(node.querySelector<HTMLElement>(".sidebar-thread-end")?.dataset.end).toBe(end);
  expect(node.querySelector<HTMLElement>(".thread-item")?.hasAttribute("data-unread")).toBe(unread);
});

it.each([
  [true, "unread", true, "completed"],
  [false, "age", false, undefined],
] as const)(
  "normalizes and renders a legacy done=%s thread",
  async (done, end, unread, outcome) => {
    await act(async () =>
      threadStore.getState().receive(
        hostMessage({
          version: PROTOCOL_VERSION,
          id: "legacy",
          kind: "response",
          type: "threads.result",
          payload: {
            threads: [
              {
                id: "legacy",
                thread: { scope: "program" },
                status: "Open",
                sequence: 4,
                updatedAt: 1,
                settledAt: null,
                done,
              },
            ],
          },
        }),
      ),
    );
    const thread = threadStore.getState().threads?.[0];
    expect(thread).toMatchObject({ unread, activeAt: 1 });
    if (outcome) expect(thread?.lastOutcome).toBe(outcome);
    else expect(thread).not.toHaveProperty("lastOutcome");
    expect(container.querySelector<HTMLElement>(".sidebar-thread-end")?.dataset.end).toBe(end);
  },
);

it("clears only the displayed unread mark while a send is optimistic", async () => {
  host.addThread("unread", { scope: "program", title: "Unread answer" }, "Open", {
    unread: true,
    lastOutcome: "completed",
  });
  await act(async () => host.relist());
  host.silent.add("thread.send");
  await act(async () => threadStore.getState().send("unread", "Continue"));
  expect(threadStore.getState().threads?.[0]).toMatchObject({
    status: "Working",
    unread: false,
    lastOutcome: "completed",
  });
  expect(threadStore.getState().listed?.[0]).toMatchObject({
    status: "Open",
    unread: true,
    lastOutcome: "completed",
  });
  const send = host.sent("thread.send").at(-1);
  await act(async () => host.fail(send?.id ?? ""));
  expect(threadStore.getState().threads?.[0]).toMatchObject({
    status: "Open",
    unread: true,
    lastOutcome: "completed",
  });
});

describe("a running turn's messages", () => {
  const state = () => threadStore.getState();
  beforeEach(() => act(async () => state().open("run")));

  it("says how a message is meant to arrive, to the host and in its echo", async () => {
    host.silent.add("thread.send");
    await act(async () => state().send("run", "Skip the tests", "Skip the tests", "steer"));
    expect(host.sent("thread.send").at(-1)?.payload).toMatchObject({
      threadId: "run",
      mode: "steer",
    });
    expect(state().pending.run).toMatchObject({ prompt: "Skip the tests", mode: "steer" });
    await act(async () => state().send("run", "Then open it"));
    expect(host.sent("thread.send").at(-1)?.payload).not.toHaveProperty("mode");
    expect(state().pending.run).not.toHaveProperty("mode");
  });

  it("puts a message's words back only once the host took it back", async () => {
    host.silent.add("thread.cancel-message");
    host.silent.add("thread.send");
    for (const words of ["Skip the tests", "Then open it", "And push"])
      await act(async () => state().send("run", words, words));
    await journal({ 0: "Skip the tests", 1: "Then open it", 2: "And push" }, "run");
    const cancel = (index: number, edit?: string) =>
      act(async () =>
        state().cancelMessage("run", host.sent("thread.send")[index]?.id ?? "", edit),
      );
    const cancelled = (taken: boolean) =>
      act(async () => {
        const { payload } = host.sent("thread.cancel-message").at(-1) ?? {};
        host.reply("thread.cancel-message", "thread.message-cancelled", {
          ...payload,
          cancelled: taken,
        });
      });
    await cancel(0, "Skip the tests");
    await cancelled(false);
    expect(state().unsent.run).toBeUndefined();
    expect(state().failures.run).toBe("Copilot already read that message.");
    await cancel(1);
    await cancelled(true);
    await journal({}, "run", [1]);
    expect(state().unsent.run).toBeUndefined();
    await cancel(2, "And push");
    await cancelled(true);
    await journal({}, "run", [2]);
    expect(state().unsent.run).toEqual({ words: ["And push"], focus: true });
  });

  it("puts a message's words back once when Stop took it back before Edit reached the host", async () => {
    host.silent.add("thread.cancel-message").add("thread.send").add("thread.stop");
    await act(async () => state().send("run", "Skip the tests", "Skip the tests"));
    await journal({ 0: "Skip the tests" }, "run");
    const messageId = host.sent("thread.send")[0]?.id ?? "";
    await act(async () => state().stop("run"));
    await act(async () => state().cancelMessage("run", messageId, "Skip the tests"));
    await journal({}, "run", [0]);
    await act(async () =>
      host.reply("thread.cancel-message", "thread.message-cancelled", {
        threadId: "run",
        messageId,
        cancelled: false,
      }),
    );
    expect(state().unsent.run?.words).toEqual(["Skip the tests"]);
    expect(state().failures.run).toBeUndefined();
  });

  it("returns the messages Copilot had not read when Stop ends the turn", async () => {
    host.silent.add("thread.stop").add("thread.send");
    await act(async () => state().send("run", "Skip the tests", "Skip the tests"));
    // Run again sends a message its composer never held.
    await act(async () => state().send("run", "Then open it"));
    await journal({ 0: "Skip the tests", 1: "Then open it" }, "run");
    await act(async () => state().stop("run"));
    expect(state().stopping.run).toBe(true);
    await journal({}, "run", [0, 1]);
    expect(state().unsent.run?.words).toEqual(["Skip the tests", "Then open it"]);
    await stopped("run", [0, 1]);
    expect(state().stopping.run).toBeUndefined();
    expect(state().unsent.run?.words).toEqual(["Skip the tests", "Then open it"]);
  });

  it.each(["the journal", "the reply"])(
    "returns a message sent before the window was reloaded, but not one taken back by then, from %s",
    async (source) => {
      const earlier = { threadId: "run", at: 1 };
      const sent = (sequence: number, messageId: string, prompt: string) =>
        ({ ...earlier, sequence, type: "message.sent", messageId, message: { prompt } }) as const;
      const taken = (sequence: number, messageId: string) =>
        ({
          ...earlier,
          sequence,
          type: "message.cancelled",
          messageId,
          reason: "operator",
        }) as const;
      await act(async () =>
        host.events("run", [
          sent(1, "a", "Skip the tests"),
          taken(2, "a"),
          sent(3, source, "Then open it"),
        ]),
      );
      expect(state().unsent.run).toBeUndefined();
      host.silent.add("thread.stop");
      await act(async () => state().stop("run"));
      if (source === "the journal") await act(async () => host.events("run", [taken(4, source)]));
      const cancelled = [{ messageId: source, prompt: "Then open it" }];
      await act(async () =>
        host.reply("thread.stop", "thread.stopped", { threadId: "run", cancelled }),
      );
      expect(state().unsent.run?.words).toEqual(["Then open it"]);
    },
  );
});

describe("a send the host refuses", () => {
  const box = () => container.querySelector("textarea")?.value;
  const area = () => container.querySelector("textarea") as HTMLTextAreaElement;
  const notice = () => container.querySelector(".thread-notice")?.textContent;
  const chipLabels = () =>
    all(".thread-chip > button[aria-expanded]").map((chip) => chip.textContent);
  const goTo = async (hash: string) => {
    window.location.hash = hash;
    await act(async () => window.dispatchEvent(new HashChangeEvent("hashchange")));
  };
  const refuseLast = (type: Request["type"], extra?: Record<string, unknown>) =>
    act(async () => host.fail(host.sent(type).at(-1)?.id ?? "", extra));
  const sendNow = async (words: string) => {
    await act(async () => threadStore.getState().send("t1", words, words));
    return host.sent("thread.send").at(-1)?.id ?? "";
  };
  const history = (prompts: string[]) =>
    act(async () =>
      host.events(
        "t1",
        prompts.map((prompt, index) => ({
          threadId: "t1",
          at: 1,
          sequence: index + 1,
          type: "message.sent" as const,
          messageId: `m${index + 1}`,
          message: { prompt },
        })),
      ),
    );
  beforeEach(() => host.refuseWith({ recorded: false }));

  it("puts the words back ahead of what was typed since, and a send that goes clears", async () => {
    await askAndSend("Why is the sync halted?");
    host.silent.add("thread.send");
    await type("Look again.");
    await click(buttonNamed("Send"));
    expect(box()).toBe("");
    await type("And the logs.");
    await refuseLast("thread.send");
    expect(box()).toBe("Look again.\nAnd the logs.");
    expect(notice()).toBe("Host request failed");

    host.silent.delete("thread.send");
    await click(buttonNamed("Send"));
    expect(host.sent("thread.send").at(-1)?.payload).toMatchObject({
      message: { prompt: "Look again.\nAnd the logs." },
    });
    expect(box()).toBe("");
    expect(notice()).toBeUndefined();
  });

  it("keeps the words for the thread they were sent in", async () => {
    await askAndSend("Why is the sync halted?");
    host.addThread("t9", { scope: "partition", title: "Other" }, "Open");
    host.silent.add("thread.send");
    await type("Look again.");
    await click(buttonNamed("Send"));
    await goTo("#thread/t9");
    await refuseLast("thread.send");
    expect(box()).toBe("");
    await goTo("#thread/t1");
    expect(box()).toBe("Look again.");
    expect(notice()).toBe("Host request failed");
  });

  it("puts back only the refused one of two sends in flight, and holds send for the other", async () => {
    await askAndSend("Why is the sync halted?");
    host.silent.add("thread.send");
    const first = await sendNow("First");
    await sendNow("Second");
    await act(async () => host.fail(first));
    expect(box()).toBe("First");
    expect(threadStore.getState().pending.t1?.prompt).toBe("Second");
    expect(buttonNamed("Stop")).toBeDefined();
  });

  it("puts nothing back when the host recorded the message, or does not say", async () => {
    await askAndSend("Why is the sync halted?");
    host.silent.add("thread.send");
    await type("Look again with ghp_fixture.");
    await click(buttonNamed("Send"));
    await history(["Why is the sync halted?", "Look again with [REDACTED]."]);
    await refuseLast("thread.send", { recorded: true });
    expect(box()).toBe("");
    expect(notice()).toBe("Host request failed");

    await act(async () => host.fail(await sendNow("Once more."), {}));
    expect(box()).toBe("");
  });

  it("puts the words back when a history that arrives later holds the same words", async () => {
    host.addThread("t1", { scope: "partition", title: "Settled" }, "Settled");
    await act(async () => host.relist());
    await goTo("#thread/t1");
    host.silent.add("thread.send");
    await type("Try again.");
    await click(buttonNamed("Send"));
    await history(["Try again."]);
    await refuseLast("thread.send");
    expect(box()).toBe("Try again.");
  });

  it("puts back one of two identical sends when only the other was recorded", async () => {
    await askAndSend("Why is the sync halted?");
    host.silent.add("thread.send");
    await sendNow("Try again.");
    const second = await sendNow("Try again.");
    await history(["Why is the sync halted?", "Try again."]);
    await act(async () => host.fail(second));
    expect(box()).toBe("Try again.");
  });

  it("keeps two refused messages in the order they were sent, ahead of what was typed", async () => {
    await askAndSend("Why is the sync halted?");
    host.silent.add("thread.send");
    const first = await sendNow("First");
    const second = await sendNow("Second");
    await act(async () => host.fail(first));
    await type("First\nTyped since.");
    await act(async () => host.fail(second));
    expect(box()).toBe("First\nSecond\nTyped since.");
  });

  it("keeps the text typed since exactly, moves its selection with it and leaves focus alone", async () => {
    await askAndSend("Why is the sync halted?");
    host.silent.add("thread.send");
    await type("Look again.");
    await click(buttonNamed("Send"));
    await type("  and the logs \n");
    const model = buttonNamed(/^Model: /);
    await act(async () => {
      area().setSelectionRange(2, 5);
      model.focus();
    });
    await refuseLast("thread.send");
    expect(box()).toBe("Look again.\n  and the logs \n");
    expect([area().selectionStart, area().selectionEnd]).toEqual([14, 17]);
    expect(document.activeElement).toBe(model);

    await type("Once more.");
    await click(buttonNamed("Send"));
    await type("  ");
    await refuseLast("thread.send");
    expect(box()).toBe("Once more.\n  ");
  });

  it("puts a refused first message back in the thread it started, with its chip", async () => {
    host.failing.add("thread.send");
    await askAndSend("Why is the sync halted?");
    expect(window.location.hash).toBe("#thread/t1");
    expect(box()).toBe("Why is the sync halted?");
    expect(chipLabels()).toEqual([`${halted.title} · trimmed`]);
    expect(notice()).toBe("Host request failed");

    host.failing.delete("thread.send");
    await click(buttonNamed("Send"));
    expect(host.sent("thread.send").at(-1)?.payload).toMatchObject({
      message: { prompt: "Why is the sync halted?", attachments: [PACKED.attachment] },
    });
    expect(chipLabels()).toEqual([]);
  });

  it("keeps a refused chip-only first message's chip, to send again or remove", async () => {
    host.failing.add("thread.send");
    host.chips.set(PACKED.id, PACKED);
    await openRow(halted);
    await click(askAbout() as HTMLElement);
    await click(buttonNamed("Send"));
    expect(window.location.hash).toBe("#thread/t1");
    expect(chipLabels()).toEqual([`${halted.title} · trimmed`]);
    expect(buttonNamed("Send").hasAttribute("disabled")).toBe(false);
    await click(buttonNamed(`Remove ${halted.title} · trimmed`));
    expect(chipLabels()).toEqual([]);
    expect(buttonNamed("Send").hasAttribute("disabled")).toBe(true);
  });

  it("sends a refused chip-only first message's chip again from the empty composer", async () => {
    host.failing.add("thread.send");
    host.chips.set(PACKED.id, PACKED);
    await openRow(halted);
    await click(askAbout() as HTMLElement);
    await click(buttonNamed("Send"));
    host.failing.delete("thread.send");
    await click(buttonNamed("Send"));
    expect(host.sent("thread.send").at(-1)?.payload).toMatchObject({
      message: { prompt: CHIP_ONLY_PROMPT, attachments: [PACKED.attachment] },
    });
    expect(chipLabels()).toEqual([]);
  });

  it("leaves a refused first message's chip for the composer when a board action sends", async () => {
    host.failing.add("thread.send");
    host.chips.set(PACKED.id, PACKED);
    await openRow(halted);
    await click(askAbout() as HTMLElement);
    await act(async () => threadStore.getState().setDraftScope("template"));
    await type("Why is the sync halted?");
    await click(buttonNamed("Send"));
    expect(window.location.hash).toBe("#thread/t1");
    expect(chipLabels()).toEqual([`${halted.title} · trimmed`]);

    host.failing.delete("thread.send");
    const target = "77e1a05".padEnd(40, "0");
    await act(async () =>
      threadStore.setState(({ rollouts }) => ({
        rollouts: {
          ...rollouts,
          t1: {
            threadId: "t1",
            merge: false,
            sync: true,
            boards: [
              {
                target,
                laneRoom: "no lane cap set",
                rows: [
                  { service: "partition", repo: "org/partition", group: "Held", action: "sync" },
                ],
                cardIds: [],
              },
            ],
          },
        },
      })),
    );
    await click(buttonNamed("Sync partition"));
    expect(host.sent("thread.send").at(-1)?.payload).toEqual({
      threadId: "t1",
      message: { prompt: "Sync Template on partition." },
    });
    expect(chipLabels()).toEqual([`${halted.title} · trimmed`]);

    await click(buttonNamed("Send"));
    expect(host.sent("thread.send").at(-1)?.payload).toMatchObject({
      message: { prompt: "Why is the sync halted?", attachments: [PACKED.attachment] },
    });
    expect(chipLabels()).toEqual([]);
    const sends = host.sent("thread.send").map(({ payload }) => JSON.stringify(payload));
    expect(sends.map((sent) => sent.includes("Sync Template on partition."))).toEqual([
      false,
      true,
      false,
    ]);
    expect(sends.filter((sent) => sent.includes(PACKED.attachment.name))).toHaveLength(2);
  });

  it("packs a refused first message's stale chip again and holds send until it is packed", async () => {
    host.silent.add("thread.send");
    await askAndSend("Why is the sync halted?");
    host.silent.add("thread.chip");
    await refuseLast("thread.send", { code: "stale_preview", recorded: false });
    expect(host.sent("thread.chip").at(-1)?.payload).toEqual({ id: PACKED.id });
    expect(chipLabels()).toEqual([]);
    expect(box()).toBe("Why is the sync halted?");
    expect(buttonNamed("Send").hasAttribute("disabled")).toBe(true);
    await act(async () => host.release("thread.chip"));
    expect(chipLabels()).toEqual([`${halted.title} · trimmed`]);
    expect(buttonNamed("Send").hasAttribute("disabled")).toBe(false);
  });

  it("carries what was typed while a thread started into it, after the refused first message", async () => {
    host.silent.add("thread.start");
    host.failing.add("thread.send");
    await askAndSend("Why is the sync halted?");
    await type("Also the lag.");
    await act(async () => host.release("thread.start"));
    expect(window.location.hash).toBe("#thread/t1");
    expect(box()).toBe("Why is the sync halted?\nAlso the lag.");
    expect(notice()).toBe("Host request failed");
  });

  it("keeps what was typed while a refused thread was starting, after the words and with the chip", async () => {
    host.silent.add("thread.start");
    await askAndSend("Why is the sync halted?");
    await type("Also the lag.");
    await refuseLast("thread.start");
    expect(window.location.hash).toBe("#thread/new");
    expect(box()).toBe("Why is the sync halted?\nAlso the lag.");
    expect(chipLabels()).toEqual([`${halted.title} · trimmed`]);
    expect(notice()).toBe("Host request failed");
  });
});

it("keeps the first message and its chip unsent when the chosen destination did not start", async () => {
  host.chips.set(PACKED.id, PACKED);
  host.failLanding("Upstream could not be fetched.");
  await act(async () => {
    threadStore.getState().startDraft("partition", null, undefined, undefined, "upstream");
    threadStore.getState().attachDraftChip({ subject: PACKED.id, label: halted.title });
  });
  await act(async () => {
    threadStore.getState().sendDraft({ words: "Change README.md", chipOnly: false }, (id) => {
      window.location.hash = `#thread/${id}`;
    });
  });
  expect(host.sent("thread.start").at(-1)?.payload).toMatchObject({
    landsIn: { target: "upstream" },
  });
  expect(host.sent("thread.send")).toEqual([]);
  expect(container.querySelector(".thread-notice")?.textContent).toBe(
    "Not sent. Upstream did not start: Upstream could not be fetched.",
  );
  expect(container.querySelector("textarea")?.value).toBe("Change README.md");
  expect(threadStore.getState().chips.t1).toMatchObject({
    subject: { id: PACKED.id },
    chip: { state: "done", ok: true },
  });
});

it("persists an Upstream draft's starting place in thread.start", async () => {
  await act(async () => {
    threadStore
      .getState()
      .startDraft("program", null, { label: "Upstream", route: { kind: "upstream" } });
    threadStore.getState().sendDraft({ words: "Why?", chipOnly: false }, () => {});
  });
  expect(host.sent("thread.start").at(-1)?.payload).toMatchObject({
    scope: "program",
    startedOn: "upstream",
  });
});

const popup = () => document.querySelector<HTMLElement>(".model-picker");
const inPopup = (name: string) => {
  const found = [...(popup()?.querySelectorAll("button") ?? [])].find(
    (button) => (button.getAttribute("aria-label") ?? button.textContent) === name,
  );
  if (!found) throw new Error(`No ${name} in the model picker`);
  return found;
};
async function chooseModel(name: string) {
  await click(buttonNamed(/^Model: /));
  await click(inPopup(name));
}

it("starts new threads on the Settings model, and a thread's own choice outlives it", async () => {
  localStorage.setItem(MODELS_STORAGE_KEY, JSON.stringify({ start: "opus" }));
  await askAndSend("Why is the sync halted?");
  expect(host.sent("thread.send").at(-1)?.payload).toMatchObject({
    message: { model: "opus", reasoningEffort: "high" },
  });
  await act(async () => startOn("sonnet"));
  expect(buttonNamed(/^Model: /).getAttribute("aria-label")).toBe("Model: Opus · High");

  await askAndSend("And on Auto?", () => chooseModel("Auto"));
  expect(host.sent("thread.send").at(-1)?.payload).toMatchObject({ message: { model: "auto" } });
});

it("keeps a thread whose messages name no model off the Settings model", () => {
  const prefs = { starred: [], hidden: [], start: "opus" };
  const base = { threadId: "t1", at: 1 };
  const created = {
    ...base,
    sequence: 1,
    type: "thread.created" as const,
    thread: { scope: "indexer" },
  };
  const sent = {
    ...base,
    sequence: 2,
    type: "message.sent" as const,
    messageId: "m1",
    message: { prompt: "Why?" },
  };
  const state = (events: ThreadWireEvent[]) => ({
    choices: {},
    catalog: null,
    events: { t1: events },
  });
  expect(threadChoice(state([]), "t1", prefs)).toBeNull();
  expect(threadChoice(state([created]), "t1", prefs)).toEqual({ model: "opus" });
  expect(threadChoice(state([created, sent]), "t1", prefs)).toBeNull();
});

it("opens Settings on Models from the picker", async () => {
  await askAndSend("Why is the sync halted?");
  await chooseModel("Choose models…");
  expect(popup()).toBeNull();
  expect(document.querySelector("[data-settings-section='models']")).not.toBeNull();
});

it("sends a model chosen in a thread to the host route and names it under the message", async () => {
  await askAndSend("Why is the sync halted?");
  await chooseModel("Opus");
  await type("Look again.");
  await click(buttonNamed("Send"));
  expect(host.sent("thread.send").at(-1)?.payload).toEqual({
    threadId: "t1",
    message: { prompt: "Look again.", model: "opus", reasoningEffort: "high" },
  });

  const base = { threadId: "t1", at: 1 };
  await act(async () =>
    host.events("t1", [
      { ...base, sequence: 1, type: "thread.created", thread: { scope: "indexer" } },
      { ...base, sequence: 2, type: "message.sent", messageId: "m1", message: { prompt: "Why?" } },
      { ...base, sequence: 3, type: "turn.started", turnId: "u1", messageId: "m1" },
      { ...base, sequence: 4, type: "turn.finished", turnId: "u1", outcome: "completed" },
      {
        ...base,
        sequence: 5,
        type: "message.sent",
        messageId: "m2",
        message: { prompt: "Look again.", model: "opus", reasoningEffort: "high" },
      },
      { ...base, sequence: 6, type: "turn.started", turnId: "u2", messageId: "m2" },
    ]),
  );
  expect(all(".thread-user-foot > span:last-child").map((row) => row.textContent)).toEqual([
    "Auto",
    "Opus High",
  ]);
});

it("shows a sent message at once, stops a draft's turn once it begins, and reads it as stopped", async () => {
  host.silent.add("thread.start");
  host.silent.add("thread.send");
  window.location.hash = "#service/partition";
  await act(async () => window.dispatchEvent(new HashChangeEvent("hashchange")));
  await click(buttonNamed("New thread in partition"));
  await type("Why did the last sync stop?");
  await click(buttonNamed("Send"));
  expect(all(".thread-user-bubble p").map((row) => row.textContent)).toEqual([
    "Why did the last sync stop?",
  ]);
  expect(container.querySelector(".thread-live-phase")?.textContent).toBe("Waiting to start");

  await click(buttonNamed("Stop"));
  expect(container.querySelector(".thread-live-phase")?.textContent).toBe("Stopping");
  expect(host.sent("thread.stop")).toEqual([]);
  const [start] = host.sent("thread.start");
  await act(async () =>
    threadStore.getState().receive(
      hostMessage({
        version: PROTOCOL_VERSION,
        id: start?.id,
        kind: "response",
        type: "thread.started",
        payload: { threadId: "t9", landsIn: { target: "asking" }, thread: summary("t9") },
      }),
    ),
  );
  expect(window.location.hash).toBe("#thread/t9");
  const order = host.posted
    .filter(({ type }) => type === "thread.send" || type === "thread.stop")
    .map(({ type, payload }) => [type, "threadId" in payload ? payload.threadId : ""]);
  expect(order).toEqual([
    ["thread.send", "t9"],
    ["thread.stop", "t9"],
  ]);
  expect(all('#app-sidebar [data-thread-row="t9"]')).toHaveLength(1);
  expect(container.querySelector(".thread-live-phase")?.textContent).toBe("Stopping");

  const base = { threadId: "t9", at: Date.now() };
  await act(async () =>
    host.events("t9", [
      { ...base, sequence: 1, type: "thread.created", thread: { scope: "partition" } },
      {
        ...base,
        sequence: 2,
        type: "message.sent",
        messageId: "m1",
        message: { prompt: "Why did the last sync stop?" },
      },
      { ...base, sequence: 3, type: "turn.started", turnId: "u1", messageId: "m1" },
      {
        ...base,
        sequence: 4,
        type: "turn.finished",
        turnId: "u1",
        outcome: "stopped",
        reason: "operator",
      },
    ]),
  );
  expect(container.querySelector(".thread-fold")?.textContent).toMatch(/^Stopped after \d+s$/);
  expect(container.querySelector(".thread-live")).toBeNull();
  expect(all(".thread-user-bubble p")).toHaveLength(1);
});

it("keeps an early Stop across a reconnect that replays the held start", async () => {
  window.location.hash = "#service/partition";
  await act(async () => window.dispatchEvent(new HashChangeEvent("hashchange")));
  await click(buttonNamed("New thread in partition"));
  await type("Why did the last sync stop?");
  host.disconnect();
  await click(buttonNamed("Send"));
  await click(buttonNamed("Stop"));
  expect(host.posted.filter(({ type }) => type === "thread.start")).toEqual([]);
  await act(async () => host.hello());
  const order = host.posted
    .filter(({ type }) => ["thread.start", "thread.send", "thread.stop"].includes(type))
    .map(({ type, payload }) => [type, "threadId" in payload ? payload.threadId : ""]);
  expect(order).toEqual([
    ["thread.start", ""],
    ["thread.send", "t1"],
    ["thread.stop", "t1"],
  ]);
});

/** The journal holds these of the messages sent, by their place in that order, in these words. */
const journal = (held: Record<number, string>, threadId = "t1", takenBack: number[] = []) =>
  act(async () => {
    const last = threadStore.getState().events[threadId]?.at(-1)?.sequence ?? 0;
    const messageId = (index: number) =>
      host.sent("thread.send")[index]?.id ?? "an earlier message";
    host.events(
      threadId,
      [
        ...Object.entries(held).map(([index, prompt]) => ({
          type: "message.sent" as const,
          messageId: messageId(Number(index)),
          message: { prompt },
        })),
        ...takenBack.map((index) => ({
          type: "message.cancelled" as const,
          messageId: messageId(index),
          reason: "operator" as const,
        })),
      ].map((event, place) => ({
        ...event,
        threadId,
        at: Date.now(),
        sequence: last + place + 1,
      })),
    );
  });
/** The host's answer to the last Stop, naming the sends it took back by their place. */
const stopped = (threadId: string, takenBack: number[]) =>
  act(async () =>
    host.reply("thread.stop", "thread.stopped", {
      threadId,
      cancelled: takenBack.map((index) => ({
        messageId: host.sent("thread.send")[index]?.id,
        prompt: prompts()[index],
      })),
    }),
  );
const prompts = () =>
  host.sent("thread.send").map(({ payload }) => "message" in payload && payload.message.prompt);

describe("a message in a thread whose host is lost for good", () => {
  const reason = "Host stopped after repeated crashes. Restart SPI Code to reconnect.";
  const box = () => container.querySelector("textarea")?.value;
  const lose = () => act(async () => host.unavailable(reason));
  const send = async (words: string) => {
    await type(words);
    await click(buttonNamed("Send"));
  };
  beforeEach(async () => {
    host.addThread("t1", { scope: "indexer", title: "First" }, "Open");
    host.silent.add("thread.send");
    await act(async () => host.relist());
    await go("#thread/t1");
  });

  const orders = {
    "no host ever started": async () => {
      host.disconnect();
      await send("Look again.");
      await type("Also the lag.");
      await lose();
    },
    "it was lost before it answered": async () => {
      await send("Look again.");
      await type("Also the lag.");
      await lose();
      // The desktop says so again for each later request.
      await lose();
    },
    "it was lost before the message was sent": async () => {
      await lose();
      await send("Look again.");
      await type("Also the lag.");
      const { id } = host.sent("thread.send").at(-1) ?? { id: "" };
      await act(async () => host.fail(id, { code: "host_unavailable", message: reason }));
    },
  };
  describe.each(Object.keys(orders) as (keyof typeof orders)[])("because %s", (order) => {
    beforeEach(() => orders[order]());

    it("goes back above what was typed since, with the reason, on every visit", async () => {
      for (const _ of ["first", "again"]) {
        expect(box()).toBe("Look again.\nAlso the lag.");
        expect(notice()).toBe(reason);
        expect(all(".thread-user-bubble")).toEqual([]);
        await go("#today");
        await go("#thread/t1");
      }
    });

    it("is sent again only by the operator, as it was left, and then is gone from the box", async () => {
      const before = host.sent("thread.send").length;
      await type("Look at the lag.");
      await go("#today");
      await go("#thread/t1");
      expect(box()).toBe("Look at the lag.");
      await act(async () => host.hello());
      expect(host.sent("thread.send")).toHaveLength(before);

      await click(buttonNamed("Send"));
      expect(prompts().slice(before)).toEqual(["Look at the lag."]);
      expect(notice()).toBeNull();
      await go("#today");
      await go("#thread/t1");
      expect(box()).toBe("");
    });
  });

  it("goes back when the host is lost on another page", async () => {
    await send("Look again.");
    await go("#today");
    await lose();
    await go("#thread/t1");
    expect(box()).toBe("Look again.");
    expect(notice()).toBe(reason);
  });

  const attachPage = async (label: string) => {
    const id = `page:${label}`;
    host.chips.set(id, { ...PACKED, id });
    await act(async () => threadStore.getState().attachChip("t1", { subject: id, label }));
  };
  const attached = () => threadStore.getState().chips.t1?.subject.label;

  it("goes back in the order sent, without the one the journal already holds", async () => {
    await send("Look again.");
    await send("Also the lag.");
    await send("And the release.");
    await journal({ 0: "Look again." });
    await lose();
    expect(box()).toBe("Also the lag.\nAnd the release.");
    expect(all(".thread-user-bubble p").map(({ textContent }) => textContent)).toEqual([
      "Look again.",
    ]);
  });

  it("goes back when the journal holds the same words from an earlier message", async () => {
    await send("Look again.");
    await journal({ [-1]: "Look again." });
    await lose();
    expect(box()).toBe("Look again.");
  });

  it("goes back once when it was sent twice and recorded once", async () => {
    await send("Look again.");
    await send("Look again.");
    await journal({ 1: "Look again." });
    await lose();
    expect(box()).toBe("Look again.");
  });

  it("stays out of the box, with its page, when the journal recorded it in other words", async () => {
    await attachPage("Today");
    await send("Explain client-key-data: example in this document");
    await journal({ 0: "Explain client-key-data: [REDACTED] in this document" });
    await attachPage("Upstream");
    await type("Also the lag.");
    await lose();
    expect(box()).toBe("Also the lag.");
    expect(attached()).toBe("Upstream");
    expect(notice()).toBe(reason);
  });

  it.each([
    ["the page attached since", "Upstream", "Upstream"],
    ["its own page when none was attached since", undefined, "Today"],
  ])("goes back with %s", async (_, since, page) => {
    await attachPage("Today");
    await send("Look again.");
    if (since) await attachPage(since);
    await lose();
    expect(box()).toBe("Look again.");
    expect(attached()).toBe(page);
  });

  it("goes back with the last of two messages' pages", async () => {
    await attachPage("Today");
    await send("Look again.");
    await attachPage("Upstream");
    await send("Also the lag.");
    await lose();
    expect(box()).toBe("Look again.\nAlso the lag.");
    expect(attached()).toBe("Upstream");
  });
});

describe("a message the host restarted on", () => {
  const box = () => container.querySelector("textarea")?.value;
  const shown = () => all(".thread-user-bubble p").map(({ textContent }) => textContent);
  const restart = () => act(async () => host.hello());
  const press = async (words: string) => {
    await type(words);
    await click(buttonNamed("Send"));
  };
  beforeEach(async () => {
    host.addThread("t1", { scope: "indexer", title: "First" }, "Open");
    host.addThread("t2", { scope: "legal", title: "Second" }, "Open");
    host.silent.add("thread.send");
    await act(async () => host.relist());
    await go("#thread/t1");
    host.silent.add("thread.subscribe");
  });

  const reason = "Not run: SPI Code restarted before it started.";

  it("stays shown until the new host's journal is read, then goes back above what was typed since", async () => {
    await press("Look again.");
    await type("Also the lag.");
    await restart();
    expect(shown()).toEqual(["Look again."]);
    expect(box()).toBe("Also the lag.");

    await journal({});
    for (const _ of ["first", "again"]) {
      expect(box()).toBe("Look again.\nAlso the lag.");
      expect(shown()).toEqual([]);
      expect(notice()).toBe(reason);
      await go("#today");
      await go("#thread/t1");
    }
    expect(prompts()).toHaveLength(1);
  });

  it("stays in the thread when the journal holds it, in whatever words", async () => {
    await press("Explain client-key-data: example");
    await restart();
    await journal({ 0: "Explain client-key-data: [REDACTED]" });
    expect(shown()).toEqual(["Explain client-key-data: [REDACTED]"]);
    expect(box()).toBe("");
    expect(notice()).toBeNull();
  });

  it("goes back without the one sent after it, which the journal holds", async () => {
    await press("Look again.");
    await press("Also the lag.");
    await press("And the release.");
    await restart();
    await journal({ 1: "Also the lag." });
    expect(box()).toBe("Look again.\nAnd the release.");
    expect(shown()).toEqual(["Also the lag."]);
    expect(prompts()).toHaveLength(3);
  });

  it("is not settled by the batch of a subscription made before the restart", async () => {
    const before = host.sent("thread.subscribe").at(-1)?.id;
    await press("Look again.");
    await restart();
    await act(async () => host.events("t1", [], before));
    expect(shown()).toEqual(["Look again."]);
    await journal({ 0: "Look again." });
    expect(shown()).toEqual(["Look again."]);
    expect(box()).toBe("");
    expect(notice()).toBeNull();
  });

  it("does not hold back a message or a Stop that follows the restart", async () => {
    await press("Look again.");
    await restart();
    await press("Also the lag.");
    await click(buttonNamed("Stop"));
    expect(prompts()).toEqual(["Look again.", "Also the lag."]);
    expect(host.sent("thread.stop")).toHaveLength(1);
    await journal({});
    expect(box()).toBe("Look again.");
    expect(prompts()).toHaveLength(2);
  });

  it("goes back with its Stop, which does not reach the message sent after it", async () => {
    await press("Look again.");
    await click(buttonNamed("Stop"));
    await press("Also the lag.");
    await restart();
    await journal({ 1: "Also the lag." });
    expect(box()).toBe("Look again.");
    expect(shown()).toEqual(["Also the lag."]);
    expect(host.sent("thread.stop")).toHaveLength(1);
  });

  describe("and a Stop took back", () => {
    const answered = () => stopped("t1", [2]);
    beforeEach(async () => {
      host.silent.add("thread.stop");
      for (const words of ["Look again.", "Run it.", "Open it."]) await press(words);
      await click(buttonNamed("Stop"));
      await type("Also the lag.");
      await restart();
    });

    it.each(["before", "after"])(
      "goes back below an earlier one the journal lacks, when Stop answers %s the read",
      async (order) => {
        if (order === "before") await answered();
        await journal({ 1: "Run it.", 2: "Open it." }, "t1", [2]);
        if (order === "after") await answered();
        expect(box()).toBe("Look again.\nOpen it.\nAlso the lag.");
        expect(shown()).toEqual(["Run it."]);
        expect(notice()).toBe(reason);
        expect(prompts()).toHaveLength(3);
      },
    );

    it.each([
      ["its thread cannot be read", "Host request failed"],
      ["the host is lost for good", "Host stopped."],
    ])("goes back once when %s, also after a later read", async (why, said) => {
      await answered();
      await act(async () =>
        said === "Host stopped."
          ? host.unavailable(said)
          : host.fail(host.sent("thread.subscribe").at(-1)?.id ?? ""),
      );
      expect(box(), why).toBe("Look again.\nRun it.\nOpen it.\nAlso the lag.");
      expect(notice()).toBe(said);
      await journal({ 1: "Run it." });
      await journal({ 2: "Open it." }, "t1", [2]);
      expect(box()).toBe("Look again.\nRun it.\nOpen it.\nAlso the lag.");
    });
  });

  it.each([
    ["the last host took it back and never answered the Stop", false],
    ["a Stop takes it back after the read", true],
  ])("goes back as typed, with its page, when %s", async (_, after) => {
    host.silent.add("thread.stop");
    host.chips.set("page:Today", { ...PACKED, id: "page:Today" });
    await act(async () =>
      threadStore.getState().attachChip("t1", { subject: "page:Today", label: "Today" }),
    );
    await press("Explain client-key-data: example");
    await journal({ 0: "Explain client-key-data: [REDACTED]" });
    if (!after) await click(buttonNamed("Stop"));
    await type("Also the lag.");
    await restart();
    if (after) await journal({});
    expect(box()).toBe("Also the lag.");
    await journal({}, "t1", [0]);
    expect(box()).toBe("Explain client-key-data: example\nAlso the lag.");
    expect(threadStore.getState().chips.t1?.subject.label).toBe("Today");
    expect(notice()).toBeNull();
  });

  describe("or did not, and the operator took back", () => {
    const failRead = () =>
      act(async () => host.fail(host.sent("thread.subscribe").at(-1)?.id ?? ""));
    const actions = {
      Stop: { taken: [1, 2, 3], back: ["Look again.", "Look again.", "Open it."] },
      Edit: { taken: [2, 3], back: ["Look again.", "Open it."] },
      Cancel: { taken: [2, 3], back: [] },
    };
    type Action = keyof typeof actions;
    const take = async (action: Action) => {
      if (action === "Stop") return click(buttonNamed("Stop"));
      for (const index of actions[action].taken)
        await act(async () =>
          threadStore
            .getState()
            .cancelMessage(
              "t1",
              host.sent("thread.send")[index]?.id ?? "",
              action === "Edit" ? String(prompts()[index]) : undefined,
            ),
        );
    };
    const settle = async (action: Action) => {
      for (const index of actions[action].taken)
        await act(async () =>
          host.reply(
            "thread.send",
            "thread.sent",
            { threadId: "t1", outcome: "cancelled" },
            host.sent("thread.send")[index]?.id,
          ),
        );
    };
    /** A taken-back send is answered too: ahead of a Stop, which waits for the turn, and after a Cancel. */
    const reply = async (action: Action) => {
      const { taken } = actions[action];
      if (action === "Stop") {
        await settle(action);
        return stopped("t1", taken);
      }
      for (const { id, payload } of host.sent("thread.cancel-message"))
        await act(async () =>
          host.reply(
            "thread.cancel-message",
            "thread.message-cancelled",
            { ...payload, cancelled: true },
            id,
          ),
        );
      await settle(action);
    };
    const orders: Record<string, (action: Action) => Promise<unknown>> = {
      "the reply, then the journal": async (action) => {
        await reply(action);
        await journal({}, "t1", actions[action].taken);
      },
      "the journal, then the reply": async (action) => {
        await journal({}, "t1", actions[action].taken);
        await reply(action);
      },
      "only the reply, as the journal cannot be read": async (action) => {
        await failRead();
        await reply(action);
      },
      "only the journal, as the host restarted before it replied": async (action) => {
        await restart();
        await journal({}, "t1", actions[action].taken);
      },
      "only the journal, as the host answered the sends and no more": async (action) => {
        await failRead();
        await settle(action);
        await restart();
        await journal({}, "t1", actions[action].taken);
      },
      "neither until a second restart": async (action) => {
        await failRead();
        await restart();
        await failRead();
        await restart();
        await journal({}, "t1", actions[action].taken);
      },
    };
    const rows = Object.keys(orders).flatMap((order) =>
      (Object.keys(actions) as Action[]).map((action) => [action, order] as const),
    );

    it.each(rows)(
      "settles once what %s took back when the window hears %s",
      async (action, order) => {
        const sends = ["Run it.", "Look again.", "Look again.", "Open it."];
        for (const words of sends) await press(words);
        await journal({ ...sends });
        host.silent.add("thread.stop").add("thread.cancel-message");
        await take(action);
        await type("Also the lag.");
        await orders[order]?.(action);
        const words = [...actions[action].back, "Also the lag."].join("\n");
        expect(box()).toBe(words);

        await restart();
        await journal({}, "t1", actions[action].taken);
        expect(box()).toBe(words);
        expect(prompts()).toEqual(sends);
      },
    );
  });

  it("waits for the last host's journal when a second one crashes during the read", async () => {
    await press("Look again.");
    await restart();
    const first = host.sent("thread.subscribe").at(-1)?.id;
    await press("Also the lag.");
    await restart();
    await act(async () => host.events("t1", [], first));
    expect(shown()).toEqual(["Also the lag."]);
    expect(box()).toBe("");
    await journal({});
    expect(box()).toBe("Look again.\nAlso the lag.");
    expect(prompts()).toHaveLength(2);
  });

  it("goes back when the host is lost for good during the read", async () => {
    await press("Look again.");
    await restart();
    await act(async () => host.unavailable("Host stopped."));
    expect(box()).toBe("Look again.");
    expect(shown()).toEqual([]);
    expect(notice()).toBe("Host stopped.");
    // The desktop says so again for each later request, so asking again each time would never end.
    const lists = host.sent("threads.list").length;
    await act(async () => host.unavailable("Host stopped."));
    expect(host.sent("threads.list")).toHaveLength(lists);
    await restart();
    await journal({});
    expect(box()).toBe("Look again.");
    expect(notice()).toBe("Host stopped.");
  });

  it("goes back, with the host's reason, when its thread cannot be read", async () => {
    await press("Look again.");
    host.silent.delete("thread.subscribe");
    host.failing.add("thread.subscribe");
    await restart();
    expect(box()).toBe("Look again.");
    expect(shown()).toEqual([]);
    expect(notice()).toBe("Host request failed");
  });

  it("leaves its thread not working when the journal held it and can no longer be read", async () => {
    await press("Look again.");
    await journal({ 0: "Look again." });
    host.silent.delete("thread.subscribe");
    host.failing.add("thread.subscribe");
    await restart();
    expect(shown()).toEqual(["Look again."]);
    expect(box()).toBe("");
    expect(threadStore.getState().pending.t1).toBeUndefined();
  });

  it("is settled by its own thread's journal, whichever page is open", async () => {
    await press("Look again.");
    host.silent.delete("thread.subscribe");
    await go("#thread/t2");
    host.silent.add("thread.subscribe");
    await press("Which release?");
    await go("#today");
    await restart();
    await journal({}, "t2");
    await go("#thread/t1");
    expect(shown()).toEqual(["Look again."]);
    expect(box()).toBe("");
    await journal({ 0: "Look again." });
    await go("#thread/t2");
    expect(box()).toBe("Which release?");
  });

  it("goes with its thread when that is deleted during the read", async () => {
    await press("Look again.");
    await restart();
    await act(async () =>
      host.events("t1", [{ threadId: "t1", at: 1, sequence: 1, type: "thread.deleted" }]),
    );
    const read = host.sent("thread.subscribe").length;
    await restart();
    expect(host.sent("thread.subscribe")).toHaveLength(read);
  });

  it("is not looked for again once its thread is deleted, though the journal held it", async () => {
    await press("Look again.");
    await restart();
    await journal({ 0: "Look again." });
    await act(async () =>
      host.events("t1", [{ threadId: "t1", at: 1, sequence: 2, type: "thread.deleted" }]),
    );
    const read = host.sent("thread.subscribe").length;
    await restart();
    expect(host.sent("thread.subscribe")).toHaveLength(read);
  });

  it("goes back in a thread no page opened, when a second draft replaced its first", async () => {
    host.silent.add("thread.start");
    await go("#service/partition");
    await click(buttonNamed("New thread in partition"));
    await press("Look again.");
    await go("#service/legal");
    await click(buttonNamed("New thread in legal"));
    await act(async () => host.release("thread.start"));
    expect(prompts()).toEqual(["Look again."]);
    await restart();
    await journal({}, "t3");
    await go("#thread/t3");
    expect(box()).toBe("Look again.");
    expect(notice()).toBe(reason);
  });
});

describe("a box that took words back", () => {
  const box = () => container.querySelector("textarea")?.value;
  const tab = () =>
    act(async () =>
      container
        .querySelector("textarea")
        ?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
        ),
    );
  const revisit = async (hash: string) => {
    await go("#today");
    await go(hash);
  };

  it("keeps a completed mention out of a thread's box, and sends only the place", async () => {
    host.addThread("t1", { scope: "indexer", title: "First" }, "Open");
    host.silent.add("thread.send");
    await act(async () => host.relist());
    await go("#thread/t1");
    await type("Look again.");
    await click(buttonNamed("Send"));
    await act(async () =>
      host.fail(host.sent("thread.send").at(-1)?.id ?? "", { recorded: false }),
    );
    expect(box()).toBe("Look again.");
    host.chips.set("place:program", { ...PACKED, id: "place:program" });
    await type("@tod");
    await tab();
    await revisit("#thread/t1");
    expect(box()).toBe("");
    expect(chipLabels()).toHaveLength(1);
    await click(buttonNamed("Send"));
    expect(host.sent("thread.send").at(-1)?.payload).toMatchObject({
      message: { prompt: CHIP_ONLY_PROMPT },
    });
  });

  describe("in a refused draft", () => {
    beforeEach(async () => {
      await go("#service/entitlements");
      await click(buttonNamed("New thread in entitlements"));
      await type("Why?");
      host.silent.add("thread.start");
      await click(buttonNamed("Send"));
      await act(async () => host.fail(host.sent("thread.start").at(-1)?.id ?? ""));
      expect(box()).toBe("Why?");
    });

    it("keeps what was typed over the words", async () => {
      await type("Why not?");
      await revisit("#thread/new");
      expect(box()).toBe("Why not?");
      expect(notice()).toBe("Host request failed");
    });

    it("keeps the rest of the words when a mention is completed", async () => {
      host.chips.set("place:program", { ...PACKED, id: "place:program" });
      await type("Why? @tod");
      await tab();
      await revisit("#thread/new");
      expect(box()).toBe("Why? ");
      expect(chipLabels()).toHaveLength(1);
    });

    it("keeps the words when a page is attached from the menu", async () => {
      await attach("Today");
      await revisit("#thread/new");
      expect(box()).toBe("Why?");
    });

    it("keeps a picked suggestion", async () => {
      const suggestion = all('[aria-label="Suggestions"] button')[0] as HTMLElement;
      const words = `${suggestion.textContent}\nWhy?`;
      await click(suggestion);
      expect(box()).toBe(words);
      await revisit("#thread/new");
      expect(box()).toBe(words);
    });
  });
});

describe("a start held until the host port arrives", () => {
  const box = () => container.querySelector("textarea")?.value;
  const phase = () => container.querySelector(".thread-live-phase")?.textContent;

  beforeEach(async () => {
    await go("#service/partition");
    await click(buttonNamed("New thread in partition"));
    await type("Why did the last sync stop?");
    host.disconnect();
    await click(buttonNamed("Send"));
    await type("Also the lag.");
  });
  // The store outlives a test, and so does a start no hello has posted.
  afterEach(() => act(async () => host.hello()));

  it("keeps its draft starting, and the words typed since, when a hello posts it", async () => {
    host.silent.add("thread.start");
    await act(async () => host.hello());
    expect(phase()).toBe("Waiting to start");
    expect(notice()).toBeNull();
    expect(box()).toBe("Also the lag.");
    await act(async () =>
      threadStore.getState().sendDraft({ words: "Also the lag.", chipOnly: false }, () => {}),
    );
    expect(host.sent("thread.start")).toHaveLength(1);

    await act(async () => host.release("thread.start"));
    expect(window.location.hash).toBe("#thread/t1");
    expect(box()).toBe("Also the lag.");
    expect(
      host
        .sent("thread.send")
        .map(({ payload }) => "message" in payload && [payload.threadId, payload.message.prompt]),
    ).toEqual([["t1", "Why did the last sync stop?"]]);
  });

  it.each([
    ["starts the thread", "Also the lag. And the release."],
    ["refuses the start", "Why did the last sync stop?\nAlso the lag. And the release."],
  ])(
    "shows the words typed since after Back, and keeps them when the host %s",
    async (_, words) => {
      host.silent.add("thread.start");
      await act(async () => host.hello());
      await go("#upstream");
      expect(container.querySelector("textarea")).toBeNull();
      await act(async () => {
        goBack();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(phase()).toBe("Waiting to start");
      await type(`${box()} And the release.`);

      const starts = words.startsWith("Also");
      await act(async () =>
        starts
          ? host.release("thread.start")
          : host.fail(host.sent("thread.start").at(-1)?.id ?? ""),
      );
      expect(window.location.hash).toBe(starts ? "#thread/t1" : "#thread/new");
      expect(box()).toBe(words);
    },
  );

  it.each([
    ["the host that got it restarts too", "The host restarted before the thread started."],
    ["no host comes up", "Host stopped after repeated crashes."],
  ])("puts every word back when %s", async (_, reason) => {
    host.silent.add("thread.start");
    if (reason.startsWith("Host stopped")) await act(async () => host.unavailable(reason));
    else {
      await act(async () => host.hello());
      await act(async () => host.hello());
      expect(host.sent("thread.start")).toHaveLength(1);
    }
    expect(notice()).toBe(reason);
    expect(box()).toBe("Why did the last sync stop?\nAlso the lag.");
    expect(buttonNamed("Send").hasAttribute("disabled")).toBe(false);
  });

  it.each(["", "Stop"])(
    "drops the start with its host, %s pressed or not, and sends only what the operator sends next",
    async (stop) => {
      if (stop) await click(buttonNamed("Stop"));
      await act(async () => host.unavailable("Host stopped after repeated crashes."));
      expect(box()).toBe("Why did the last sync stop?\nAlso the lag.");
      await type("Is partition green?");
      await act(async () => host.hello());
      expect(window.location.hash).toBe("#thread/new");
      expect(box()).toBe("Is partition green?");
      expect(host.sent("thread.start")).toEqual([]);

      await click(buttonNamed("Send"));
      expect(host.sent("thread.start")).toHaveLength(1);
      expect(host.sent("thread.stop")).toEqual([]);
      expect(prompts()).toEqual(["Is partition green?"]);
    },
  );

  describe("and replaced by another draft", () => {
    const every = "Why did the last sync stop?\nAlso the lag.";
    beforeEach(async () => {
      await go("#service/legal");
      await click(buttonNamed("New thread in legal"));
      await type("Is legal green?");
    });

    it("puts the words typed since in the thread it starts once the host comes up", async () => {
      await act(async () => host.hello());
      expect(window.location.hash).toBe("#thread/new");
      expect(box()).toBe("Is legal green?");
      expect(notice()).toBeNull();
      await go("#thread/t1");
      expect(box()).toBe("Also the lag.");
      await go("#service/legal");
      await click(buttonNamed("New thread in legal"));
      expect(box()).toBe("");
    });

    it.each([
      ["the host refuses it", "Host request failed"],
      ["the host that got it restarts", "The host restarted before the thread started."],
      ["the host that got it is gone", "Host stopped after repeated crashes."],
    ])("puts every word ahead of the open draft's when %s", async (_, reason) => {
      host.silent.add("thread.start");
      await act(async () => host.hello());
      if (reason.startsWith("The host")) await act(async () => host.hello());
      else if (reason.startsWith("Host stopped")) await act(async () => host.unavailable(reason));
      else await act(async () => host.fail(host.sent("thread.start").at(-1)?.id ?? ""));
      expect(notice()).toBe(reason);
      expect(box()).toBe(`${every}\nIs legal green?`);
    });

    it("puts every word ahead of the open draft's, and starts nothing later, when no host comes up", async () => {
      await act(async () => host.unavailable("Host stopped after repeated crashes."));
      await act(async () => host.hello());
      expect(host.sent("thread.start")).toEqual([]);
      expect(notice()).toBe("Host stopped after repeated crashes.");
      expect(box()).toBe(`${every}\nIs legal green?`);
    });

    it("keeps all four messages on every visit when both starts are refused", async () => {
      host.silent.add("thread.start");
      await act(async () => host.hello());
      await click(buttonNamed("Send"));
      await type("And its lag?");
      for (const { id } of host.sent("thread.start")) await act(async () => host.fail(id));
      for (const _ of ["first", "again"]) {
        expect(box()).toBe(`${every}\nIs legal green?\nAnd its lag?`);
        await go("#service/legal");
        await go("#thread/new");
      }
    });

    it("keeps every word for the next draft when it is refused while the second one starts", async () => {
      host.silent.add("thread.start");
      await act(async () => host.hello());
      await click(buttonNamed("Send"));
      const [first] = host.sent("thread.start");
      await act(async () => host.fail(first?.id ?? ""));
      expect(box()).toBe("");
      await act(async () => host.release("thread.start"));
      expect(window.location.hash).toBe("#thread/t1");
      expect(box()).toBe("");
      await go("#service/legal");
      await click(buttonNamed("New thread in legal"));
      expect(box()).toBe(every);
      await go("#service/legal");
      await go("#thread/new");
      expect(box()).toBe(every);
    });
  });

  it("opens another draft from ⌘N, and leaves the one starting in its own scope", async () => {
    await newKey();
    await filterPicker("legal");
    await pickerKey("Enter");
    expect(heading()).toContain("legal");
    expect(box()).toBe("");
    await act(async () => host.hello());
    expect(host.sent("thread.start").map(({ payload }) => payload)).toMatchObject([
      { scope: "partition" },
    ]);
    expect(window.location.hash).toBe("#thread/new");
    await go("#thread/t1");
    expect(box()).toBe("Also the lag.");
  });

  describe("and answered while the operator does something else", () => {
    const every = "Why did the last sync stop?\nAlso the lag.";
    const answers = {
      refuses: () => host.fail(host.sent("thread.start").at(-1)?.id ?? ""),
      restarts: () => host.hello(),
      starts: () => host.release("thread.start"),
    };
    const answer = (how: keyof typeof answers) => act(async () => answers[how]());
    beforeEach(async () => {
      host.silent.add("thread.start");
      await act(async () => host.hello());
    });

    it.each([
      ["refuses", "legal"],
      ["restarts", "legal"],
      ["refuses", "partition"],
      ["restarts", "partition"],
    ] as const)(
      "moves the draft with every word when the host %s before %s is picked",
      async (how, scope) => {
        await newKey();
        await filterPicker(scope);
        picker()?.querySelector("input")?.focus();
        await answer(how);
        expect(document.activeElement).toBe(picker()?.querySelector("input"));
        await pickerKey("Enter");
        expect(heading()).toContain(scope);
        expect(box()).toBe(every);
      },
    );

    it.each(["legal", "partition"])(
      "keeps the words typed since for the thread that started before %s is picked",
      async (scope) => {
        await newKey();
        await filterPicker(scope);
        await answer("starts");
        await pickerKey("Enter");
        expect(heading()).toContain(scope);
        expect(box()).toBe("");
        await go("#thread/t1");
        expect(box()).toBe("Also the lag.");
        expect(host.sent("thread.send")).toHaveLength(1);
      },
    );

    it.each([
      ["refuses", every],
      ["restarts", every],
      ["starts", "Also the lag."],
    ] as const)(
      "shows the words when the host %s and the picker is closed, or opened again",
      async (how, words) => {
        await newKey();
        await answer(how);
        await newKey();
        await pickerKey("Escape");
        expect(picker()).toBeNull();
        expect(box()).toBe(words);
        if (how !== "starts") expect(document.activeElement?.tagName).toBe("TEXTAREA");
      },
    );

    it("keeps the words typed since when another thread is opened from under the picker", async () => {
      await newKey();
      await answer("starts");
      await go("#service/legal");
      await pickerKey("Escape");
      await go("#thread/t1");
      expect(box()).toBe("Also the lag.");
    });

    it.each(["refuses", "restarts"] as const)(
      "puts every word in the next draft, once, when the host %s on another page",
      async (how) => {
        await go("#service/legal");
        await answer(how);
        await click(buttonNamed("New thread in legal"));
        expect(box()).toBe(every);
        expect(notice()).toBe(
          how === "refuses"
            ? "Host request failed"
            : "The host restarted before the thread started.",
        );
        await go("#service/legal");
        await click(buttonNamed("New thread in legal"));
        expect(box()).toBe("");
      },
    );

    describe("with something over the page", () => {
      const press = (init: KeyboardEventInit) =>
        act(async () => {
          window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));
        });
      const resize = (width: number) =>
        act(async () => {
          Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
          window.dispatchEvent(new Event("resize"));
        });
      const settings = () => document.querySelector<HTMLElement>(".settings");
      const cancel = () =>
        [...document.querySelectorAll<HTMLElement>('[role="alertdialog"] button')].find(
          ({ textContent }) => textContent === "Cancel",
        );
      const veil = () => container.querySelector<HTMLElement>('[data-slot="sidebar-backdrop"]');
      const covers = {
        "the scope picker": { open: newKey, over: picker, close: () => pickerKey("Escape") },
        Find: {
          open: () => press({ key: "k", ctrlKey: true }),
          over: find,
          close: () => press({ key: "k", ctrlKey: true }),
        },
        Settings: {
          open: () => press({ key: ",", ctrlKey: true }),
          over: settings,
          close: () =>
            click(settings()?.querySelector('[aria-label="Close settings"]') as HTMLElement),
        },
        "the delete dialog": {
          open: async () => {
            host.addThread("t8", { scope: "indexer", title: "Old" }, "Settled");
            await act(async () => host.relist());
            await click(buttonNamed(/^Settled 1/));
            await act(async () =>
              container
                .querySelector('#app-sidebar [data-thread-row="t8"]')
                ?.dispatchEvent(
                  new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 8 }),
                ),
            );
            const item = [
              ...document.querySelectorAll<HTMLElement>(
                '[data-thread-menu="t8"] [role="menuitem"]',
              ),
            ].find(({ textContent }) => textContent === "Delete");
            await click(item as HTMLElement);
          },
          over: cancel,
          close: () => click(cancel() as HTMLElement),
        },
        "the narrow window's sidebar": {
          open: async () => {
            await resize(740);
            await press({ key: "b", ctrlKey: true });
          },
          over: veil,
          close: () => click(veil() as HTMLElement),
        },
      };
      const width = window.innerWidth;
      afterEach(() => resize(width));

      describe.each(Object.keys(covers) as (keyof typeof covers)[])("%s", (name) => {
        const { open, over, close } = covers[name];

        it("puts the refused words in the next draft when the page is left before it closes", async () => {
          await open();
          expect(over()).toBeTruthy();
          await answer("refuses");
          expect(notice()).toBe("Host request failed");
          expect(document.activeElement?.tagName).not.toBe("TEXTAREA");
          await press({ key: "l", ctrlKey: true });
          expect(window.location.hash).toBe("#today/forks");
          expect(over()).toBeTruthy();
          await close();
          expect(over()).toBeFalsy();
          await go("#service/legal");
          await click(buttonNamed("New thread in legal"));
          expect(box()).toBe(every);
        });

        it("leaves the refused words out of the next draft once it closes over them", async () => {
          await open();
          await answer("refuses");
          await close();
          expect(over()).toBeFalsy();
          expect(box()).toBe(every);
          await go("#service/legal");
          await click(buttonNamed("New thread in legal"));
          expect(box()).toBe("");
        });

        it("keeps the words typed since for the started thread when it is left before it closes", async () => {
          await open();
          await answer("starts");
          const started = window.location.hash;
          expect(started).toMatch(/^#thread\/t\d$/);
          await press({ key: "l", ctrlKey: true });
          expect(over()).toBeTruthy();
          await close();
          await go(started);
          expect(box()).toBe("Also the lag.");
        });
      });

      it("puts every word in the draft picked from another page than the one it was refused on", async () => {
        await newKey();
        await filterPicker("legal");
        await answer("refuses");
        await press({ key: "l", ctrlKey: true });
        await pickerKey("Enter");
        for (const _ of ["picked", "again"]) {
          expect(heading()).toContain("legal");
          expect(box()).toBe(every);
          expect(notice()).toBe("Host request failed");
          await go("#today/forks");
          await go("#thread/new");
        }
      });

      it("puts every word ahead of the question asked from Find over the refusal", async () => {
        await covers.Find.open();
        await answer("refuses");
        await askFind("Is legal green?");
        expect(box()).toBe(`${every}\nIs legal green?`);
      });

      it("keeps a replaced draft's words when the open draft is left before the picker closes", async () => {
        await go("#service/legal");
        await click(buttonNamed("New thread in legal"));
        await newKey();
        await answer("refuses");
        await press({ key: "l", ctrlKey: true });
        await pickerKey("Escape");
        await go("#service/legal");
        await click(buttonNamed("New thread in legal"));
        expect(box()).toBe(every);
      });
    });

    it("shows every word in the draft refused on another page each time it is opened, and not in the next one", async () => {
      await go("#service/legal");
      await answer("refuses");
      for (const _ of ["first", "again"]) {
        await go("#thread/new");
        expect(box()).toBe(every);
        expect(notice()).toBe("Host request failed");
        await go("#service/legal");
      }
      await click(buttonNamed("New thread in legal"));
      expect(box()).toBe("");
    });
  });
});

it("marks an Open thread's sidebar row Working as soon as a message is sent", async () => {
  host.addThread("t1", { scope: "indexer", title: "First" }, "Open");
  host.silent.add("thread.send");
  await act(async () => {
    host.relist();
    window.location.hash = "#thread/t1";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  const row = () => container.querySelector<HTMLElement>('#app-sidebar [data-thread-row="t1"]');
  expect(row()?.closest("[data-state]")?.getAttribute("data-state")).toBe("Open");
  await type("Look again.");
  await click(buttonNamed("Send"));
  expect(row()?.closest("[data-state]")?.getAttribute("data-state")).toBe("Working");
  expect(container.querySelector(".thread-live")).not.toBeNull();
  await act(async () => host.relist());
  expect(row()?.closest("[data-state]")?.getAttribute("data-state")).toBe("Working");
});

it("offers no title menu for a thread the host does not list, and says so", async () => {
  await act(async () => host.relist());
  window.location.hash = "#thread/gone";
  await act(async () => window.dispatchEvent(new HashChangeEvent("hashchange")));
  expect(all(".thread-title-button")).toEqual([]);
  expect(container.querySelector(".thread-notice")?.textContent).toBe(
    "The host does not know this thread.",
  );
});

it("keeps the operator's words in the draft when the thread does not start, or the host restarts first", async () => {
  host.failing.add("thread.start");
  await askAndSend("Why is the sync halted?");
  expect(window.location.hash).toBe("#thread/new");
  expect(container.querySelector(".thread-notice")?.textContent).toBe("Host request failed");
  expect(container.querySelector("textarea")?.value).toBe("Why is the sync halted?");
  expect(host.sent("thread.send")).toEqual([]);

  host.failing.delete("thread.start");
  host.silent.add("thread.start");
  await click(buttonNamed("Send"));
  expect(all(".thread-user-bubble p").map((row) => row.textContent)).toEqual([
    "Why is the sync halted?",
  ]);
  expect(container.querySelector("textarea")?.value).toBe("");
  expect(container.querySelector(".thread-live-phase")?.textContent).toBe("Waiting to start");
  expect(buttonNamed("Stop")).toBeDefined();
  await act(async () => host.hello());
  expect(container.querySelector(".thread-notice")?.textContent).toBe(
    "The host restarted before the thread started.",
  );
  expect(container.querySelector("textarea")?.value).toBe("Why is the sync halted?");
  expect(buttonNamed("Send").hasAttribute("disabled")).toBe(false);
});

it("brings back the typed words after a failed start when they match the chip-only sentence", async () => {
  host.silent.add("thread.start");
  await askAndSend(CHIP_ONLY_PROMPT);
  expect(container.querySelector(".thread-live-phase")?.textContent).toBe("Waiting to start");
  const [start] = host.sent("thread.start");
  await act(async () =>
    threadStore.getState().receive(
      hostMessage({
        version: PROTOCOL_VERSION,
        id: start?.id,
        kind: "response",
        type: "error",
        payload: { code: "host_failed", message: "Host request failed" },
      }),
    ),
  );
  expect(notice()).toBe("Host request failed");
  expect(container.querySelector("textarea")?.value).toBe(CHIP_ONLY_PROMPT);
  expect(host.sent("thread.send")).toEqual([]);
});

it("lists again and resubscribes an open thread from its last event when the host says hello", async () => {
  await askAndSend("Why is the sync halted?");
  const base = { threadId: "t1", at: 1 };
  await act(async () =>
    host.events("t1", [
      { ...base, sequence: 1, type: "thread.created", thread: { scope: "indexer" } },
      { ...base, sequence: 2, type: "message.sent", messageId: "m1", message: { prompt: "Why?" } },
    ]),
  );
  const lists = host.sent("threads.list").length;
  await act(async () => host.hello());
  expect(host.sent("threads.list")).toHaveLength(lists + 1);
  expect(host.sent("thread.subscribe").map(({ payload }) => payload)).toEqual([
    { threadId: "t1", fromSequence: 0 },
    { threadId: "t1", fromSequence: 2 },
  ]);
});

const notice = () => container.querySelector(".thread-notice")?.textContent ?? null;
const chipLabels = () =>
  all(".thread-chip > button[aria-expanded]").map((chip) => chip.textContent);

it("opens a thread route before the host port arrives, and asks for it once the host says hello", async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  threadStore.setState(initialThreads, true);
  host.disconnect();
  window.location.hash = "#thread/t1";
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(<Shell />));
  expect(host.posted).toEqual([]);

  await act(async () => host.hello());
  expect(host.sent("thread.subscribe").map(({ payload }) => payload)).toEqual([
    { threadId: "t1", fromSequence: 0 },
  ]);
  expect(host.sent("threads.list")).toHaveLength(1);
  expect(host.sent("models.list")).toHaveLength(1);
});

it("drops the title menu, the running turn and Stop when a replacement host cannot list its threads, or the host is unavailable", async () => {
  await askAndSend("Why is the sync halted?");
  const base = { threadId: "t1", at: 1 };
  await act(async () =>
    host.events("t1", [
      { ...base, sequence: 1, type: "thread.created", thread: { scope: "indexer" } },
      { ...base, sequence: 2, type: "message.sent", messageId: "m1", message: { prompt: "Why?" } },
      { ...base, sequence: 3, type: "turn.started", turnId: "u1", messageId: "m1" },
    ]),
  );
  expect(container.querySelector(".thread-live")).not.toBeNull();
  expect(buttonNamed("Stop")).toBeDefined();

  host.failing.add("threads.list");
  host.failing.add("thread.subscribe");
  await act(async () => host.hello());
  expect(all(".thread-title-button, .thread-live")).toEqual([]);
  expect(all('#app-sidebar [data-thread-row="t1"]')).toEqual([]);
  expect(all('button[aria-label="Stop"]')).toEqual([]);

  host.failing.clear();
  await act(async () => host.hello());
  expect(container.querySelector(".thread-live")).not.toBeNull();
  await act(async () => host.unavailable("Host stopped after repeated crashes."));
  expect(all(".thread-title-button, .thread-live")).toEqual([]);
  expect(all('#app-sidebar [data-thread-row="t1"]')).toEqual([]);
});

it("finishes a pack the host was interrupted in: a restart packs again, an unavailable host says why", async () => {
  host.silent.add("thread.chip");
  await openRow(halted);
  await click(askAbout() as HTMLElement);
  await type("Why is the sync halted?");
  expect(notice()).toBe("Packing what you were looking at…");

  host.silent.delete("thread.chip");
  host.chips.set(PACKED.id, PACKED);
  await act(async () => host.hello());
  expect(host.sent("thread.chip")).toHaveLength(2);
  expect(chipLabels()).toEqual([`${halted.title} · trimmed`]);
  expect(notice()).toBeNull();
  expect(container.querySelector("textarea")?.value).toBe("Why is the sync halted?");
  expect(buttonNamed("Send").hasAttribute("disabled")).toBe(false);

  host.silent.add("thread.chip");
  await click(askAbout() as HTMLElement);
  expect(notice()).toBe("Packing what you were looking at…");
  await act(async () => host.unavailable("Host stopped after repeated crashes."));
  expect(notice()).toBe("Host stopped after repeated crashes.");
  expect(chipLabels()).toEqual([]);
});

it("offers Ask about this on a service Overview fork row, scoped to that fork", async () => {
  const body = ViewSnapshotSchema.parse(JSON.parse(readGenerated("service/snapshot-1116.json")));
  watchStore.setState({ snapshot: { cursor: body.cursor, body } });
  const row = "sync-run:search";
  window.location.hash = routeHash({ kind: "service", id: "search", tab: "overview", row });
  await act(async () => window.dispatchEvent(new HashChangeEvent("hashchange")));
  const ask = container.querySelector<HTMLElement>(`[data-row="${row}"] .yours-what .ask-about`);
  expect(ask?.textContent).toBe("Ask");

  await click(ask as HTMLElement);
  expect(host.sent("thread.chip").map(({ payload }) => payload)).toEqual([{ id: row }]);
  expect(buttonNamed("What do you want to do in search, change")).toBeDefined();
});

it("refuses a send whose preview went stale, keeps the words and shows the fresh preview", async () => {
  const fresh: ChipResult = {
    ...PACKED,
    attachment: { ...PACKED.attachment, content: '{"id":"sync-run:indexer","cause":"[redacted]"}' },
  };
  host.chips.set(PACKED.id, PACKED);
  await openRow(halted);
  await click(askAbout() as HTMLElement);
  await type("Why is the sync halted?");
  host.chips.set(PACKED.id, fresh);
  const reason = "What Copilot would receive changed since its preview.";
  host.refuseStart({ code: "stale_preview", message: reason });
  await click(buttonNamed("Send"));

  expect(window.location.hash).toBe("#thread/new");
  expect(notice()).toBe(reason);
  expect(host.sent("thread.send")).toEqual([]);
  expect(container.querySelector("textarea")?.value).toBe("Why is the sync halted?");
  await click(all(".thread-chip > button[aria-expanded]")[0] as HTMLElement);
  expect(container.querySelector(".thread-chip-preview")?.textContent).toBe(
    fresh.attachment.content,
  );

  host.refuseStart();
  await click(buttonNamed("Send"));
  expect(host.sent("thread.send").map(({ payload }) => payload)).toEqual([
    {
      threadId: "t1",
      message: { prompt: "Why is the sync halted?", attachments: [fresh.attachment] },
    },
  ]);
});

it("recognizes a request URL as owned on an opened Today or place row", async () => {
  const release = line("waiting:release-approval");
  const member = release.members[0];
  if (!member) throw new Error("Fixture needs a request member");
  const requestRow = todayContent({ line: release, member, items, place });
  const requestLink = requestRow.links?.find(({ kind }) => kind === "pr" || kind === "mr");
  if (!requestLink) throw new Error("Fixture needs a request link");
  host.addThread(
    "request-thread",
    {
      scope: requestRow.scope ?? "program",
      title: "Retry the release",
      request: {
        forge: requestLink.kind === "mr" ? "gitlab" : "github",
        repository: "fixture/repository",
        requestNumber: 89,
        url: requestLink.url,
      },
      landsIn: { target: "asking" },
    },
    "Open",
  );
  await act(async () => host.relist());
  await openRow(requestRow);
  const owner = container.querySelector<HTMLButtonElement>(".ask-about--owned");
  expect(owner?.textContent).toContain("Retry the release");
  if (!owner) throw new Error("Missing request owner");
  await click(owner);
  expect(window.location.hash).toBe("#thread/request-thread");
});

const pages = () =>
  all(".thread-menu li:not(.thread-supervised) button").map(({ textContent }) => textContent);
async function attach(label: string) {
  await click(buttonNamed("Add context"));
  const row = all(".thread-menu li:not(.thread-supervised) button").find(({ textContent }) =>
    textContent?.startsWith(label),
  );
  if (!row) throw new Error(`No ${label} to attach`);
  await click(row);
}

it("offers up to three of the scope's rows that need the operator and no thread has, then the pages, as context", async () => {
  const body = watchStore.getState().snapshot?.body;
  if (!body) throw new Error("No snapshot");
  const lines = body.briefing.lines ?? [];
  const conflict = lines.find(({ id }) => id === "blocked:conflict:entitlements:121");
  if (!conflict) throw new Error("Missing fixture line");
  const extra = {
    ...conflict,
    id: "blocked:conflict:entitlements:122",
    headline: "A fourth row",
    members: conflict.members.map((member) => ({ ...member, id: "conflict:entitlements:122" })),
  };
  watchStore.setState({
    snapshot: {
      cursor: body.cursor,
      body: { ...body, briefing: { ...body.briefing, lines: [...lines, extra] } },
    },
  });
  window.location.hash = "#service/entitlements";
  await act(async () => window.dispatchEvent(new HashChangeEvent("hashchange")));
  await click(buttonNamed("New thread in entitlements"));
  await click(buttonNamed("Add context"));
  expect(pages().slice(0, 5)).toEqual([
    "Sync has a merge conflictNeeds you",
    "Release PR #89 fails 📊 Code CoverageNeeds you",
    "Template 7d269b5 not synced yetNeeds you",
    "entitlementsPage",
    "TodayPage",
  ]);
  expect(all('[aria-label="Suggestions"] button').map((row) => row.textContent)).toContain(
    'Look at "Sync has a merge conflict" and tell me what to do',
  );
  await click(buttonNamed("Add context"));

  const first = "conflict:entitlements:121";
  host.chips.set(first, { ...PACKED, id: first, trimmed: false });
  await attach("Sync has a merge conflict");
  expect(host.sent("thread.chip").map(({ payload }) => payload)).toEqual([{ id: first }]);
  expect(chipLabels()).toEqual(["Sync has a merge conflict"]);

  await type("What now?");
  await click(buttonNamed("Send"));
  expect(host.sent("thread.start").map(({ payload }) => payload)).toEqual([
    { scope: "entitlements", title: "What now?", subject: first },
  ]);

  window.location.hash = "#service/entitlements";
  await act(async () => window.dispatchEvent(new HashChangeEvent("hashchange")));
  await click(buttonNamed("New thread in entitlements"));
  await click(buttonNamed("Add context"));
  expect(pages()[0]).toBe("Release PR #89 fails 📊 Code CoverageNeeds you");
});

it("closes a chip's preview with its chip, and keeps it closed when the chip comes back", async () => {
  host.chips.set(PACKED.id, PACKED);
  host.addThread("t9", { scope: "partition", title: "Why red?" }, "Open");
  await act(async () => host.relist());
  await go("#thread/t9");
  const attach = () =>
    act(async () =>
      threadStore.getState().attachChip("t9", { subject: PACKED.id, label: halted.title }),
    );
  await attach();
  await click(all(".thread-chip > button[aria-expanded]")[0] as HTMLElement);
  expect(container.querySelector(".thread-chip-preview")).not.toBeNull();
  await type("Why?");
  await click(buttonNamed("Send"));
  expect(container.querySelector(".thread-chip-preview")).toBeNull();
  await attach();
  expect(all(".thread-chip")).toHaveLength(1);
  expect(container.querySelector(".thread-chip-preview")).toBeNull();
});

it("replaces an attached chip, and a late pack for an earlier choice changes nothing", async () => {
  host.silent.add("thread.chip");
  window.location.hash = "#service/entitlements";
  await act(async () => window.dispatchEvent(new HashChangeEvent("hashchange")));
  await click(buttonNamed("New thread in entitlements"));
  const firstId = "conflict:entitlements:121";
  const lateId = "release-red:Azure/osdu-spi-entitlements#89";
  for (let n = 0; n < 3; n += 1)
    await attach(n === 1 ? "Release PR #89" : "Sync has a merge conflict");
  const [first, late, again] = host.sent("thread.chip");
  expect([first, late, again].map((request) => request?.payload)).toEqual([
    { id: firstId },
    { id: lateId },
    { id: firstId },
  ]);
  const reply = (request: typeof first, id: string) =>
    act(async () =>
      threadStore.getState().receive(
        hostMessage({
          version: PROTOCOL_VERSION,
          id: request?.id,
          kind: "response",
          type: "thread.chip.result",
          payload: { ...PACKED, id },
        }),
      ),
    );
  await reply(late, lateId);
  await reply(first, firstId);
  expect(threadStore.getState().draft?.subject?.id).toBe(firstId);
  expect(threadStore.getState().draft?.chip).toEqual({ state: "packing" });
  expect(notice()).toBe("Packing what you were looking at…");
  await reply(again, firstId);
  expect(threadStore.getState().draft?.chip?.state).toBe("done");
});

it("posts one approval decision with the thread, turn and approval ids", () => {
  threadStore.getState().decideApproval("t1", "turn-1", "approval-1", false);
  expect(host.sent("thread.approval").map(({ payload }) => payload)).toEqual([
    {
      threadId: "t1",
      turnId: "turn-1",
      approvalId: "approval-1",
      approved: false,
    },
  ]);
});

const go = (hash: string) =>
  act(async () => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
const find = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Find or ask"]');

async function askFind(text: string) {
  if (!find())
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }),
      );
    });
  const field = find()?.querySelector("input");
  if (!field) throw new Error("No Find");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(find()?.querySelector("[data-highlighted]")?.textContent).toMatch(/^Ask Copilot/);
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}

it("opens a draft holding a sentence asked in Find, in the page's scope, and sends nothing", async () => {
  await go("#engineering-system");
  await askFind("Which forks have not adopted the last template change?");
  expect(find()).toBeNull();
  expect(window.location.hash).toBe("#thread/new");
  expect(heading()).toBe("What do you want to do in Template ▾");
  expect(container.querySelector("textarea")?.value).toBe(
    "Which forks have not adopted the last template change?",
  );

  await askFind("And which of them have a release PR open?");
  expect(heading()).toBe("What do you want to do in All services ▾");
  expect(container.querySelector("textarea")?.value).toBe(
    "And which of them have a release PR open?",
  );
  expect([...host.sent("thread.start"), ...host.sent("thread.send")]).toEqual([]);
});

it("lands a Template or Stack draft in Asking or the repository's main, and a draft keeps its choice only where its new scope offers it", async () => {
  const places = [
    ["#engineering-system", "Template", "template"],
    ["#environment", "Stack", "environment"],
  ] as const;
  for (const [hash, label, scope] of places) {
    await go(hash);
    await click(buttonNamed(`New thread in ${label}`));
    expect(heading()).toBe(`What do you want to do in ${label} ▾`);
    await click(all("button.thread-lands-in-chip")[0] as HTMLElement);
    expect(all("[role=menuitemradio] > span").map((item) => item.textContent)).toEqual([
      "Asking",
      "Fork · main",
    ]);
    await click(buttonNamed(/^Fork · main/));
    await type("Bump the base image.");
    await click(buttonNamed("Send"));
    expect(host.sent("thread.start").at(-1)?.payload).toMatchObject({
      scope,
      landsIn: { target: "fork-main" },
    });
  }

  await go("#engineering-system");
  await click(buttonNamed("New thread in Template"));
  await click(all("button.thread-lands-in-chip")[0] as HTMLElement);
  await click(buttonNamed(/^Fork · main/));
  await act(async () => threadStore.getState().setDraftScope("partition"));
  const chip = () => container.querySelector(".thread-lands-in-chip")?.textContent;
  expect(chip()).toBe("Lands in Fork · main▾");
  await act(async () => threadStore.getState().setDraftLandsIn("upstream"));
  await act(async () => threadStore.getState().setDraftScope("template"));
  expect(chip()).toBe("Lands in Asking▾");
  await act(async () => threadStore.getState().setDraftScope("partition"));
  await type("Only read it.");
  await click(buttonNamed("Send"));
  expect(host.sent("thread.start").at(-1)?.payload).toEqual({
    scope: "partition",
    title: "Only read it.",
  });
});

it.each([
  ["Fork · main", "fork-main"],
  ["Fork · fork_integration", "fork-integration"],
  ["Upstream", "upstream"],
])("starts a service thread that lands in %s from the draft's chip", async (label, target) => {
  await go("#service/partition");
  await click(buttonNamed("New thread in partition"));
  await click(all("button.thread-lands-in-chip")[0] as HTMLElement);
  expect(all("[role=menuitemradio] > span").map((item) => item.textContent)).toEqual([
    "Asking",
    "Fork · main",
    "Fork · fork_integration",
    "Upstream",
  ]);
  await click(
    all("[role=menuitemradio]").find((item) => item.textContent?.startsWith(label)) as HTMLElement,
  );
  await type("Bump the base image.");
  await click(buttonNamed("Send"));
  expect(host.sent("thread.start").at(-1)?.payload).toMatchObject({
    scope: "partition",
    landsIn: { target },
  });
});

it("moves an open Asking thread into a branch from its chip, with its conversation kept", async () => {
  host.addThread("t1", { scope: "partition", title: "Why is it red?" }, "Open");
  await act(async () => host.relist());
  await go("#thread/t1");
  const base = { threadId: "t1", at: 1 };
  await act(async () =>
    host.events("t1", [
      { ...base, sequence: 1, type: "thread.created", thread: { scope: "partition" } },
      { ...base, sequence: 2, type: "message.sent", messageId: "m1", message: { prompt: "Why?" } },
      { ...base, sequence: 3, type: "turn.started", turnId: "u1", messageId: "m1" },
      { ...base, sequence: 4, type: "assistant.delta", turnId: "u1", text: "A flaky test." },
      { ...base, sequence: 5, type: "turn.finished", turnId: "u1", outcome: "completed" },
    ]),
  );
  await click(all("button.thread-lands-in-chip")[0] as HTMLElement);
  await click(buttonNamed(/^Fork · fork_integration/));
  const [land] = host.sent("thread.land");
  expect(land?.payload).toEqual({ threadId: "t1", landsIn: { target: "fork-integration" } });
  expect(container.querySelector(".thread-lands-in-chip")?.textContent).toBe(
    "Lands in Fork · fork_integration",
  );
  expect(all("button.thread-lands-in-chip")).toEqual([]);

  await act(async () => host.fail(land?.id ?? ""));
  expect(notice()).toBe("Host request failed");
  await click(all("button.thread-lands-in-chip")[0] as HTMLElement);
  await click(buttonNamed(/^Fork · main/));
  const landsIn = {
    target: "fork-main",
    branch: "spi/t1",
    baseRef: "refs/remotes/origin/main",
    worktree: "/w/t1",
    head: "a".repeat(40),
  } as const;
  const landed = host.sent("thread.land").at(-1);
  host.silent.add("threads.list");
  await act(async () => {
    threadStore.getState().receive(
      hostMessage({
        version: PROTOCOL_VERSION,
        id: landed?.id,
        kind: "response",
        type: "thread.landed",
        payload: { threadId: "t1", landsIn },
      }),
    );
  });
  expect(all("button.thread-lands-in-chip")).toEqual([]);
  expect(container.querySelector(".thread-lands-in-chip")?.textContent).toBe(
    "Lands in Fork · main",
  );
  expect(all(".thread-user-bubble p").map((row) => row.textContent)).toEqual(["Why?"]);
  expect(container.querySelector(".thread-assistant")?.textContent).toContain("A flaky test.");
});

const supervised = () => {
  const row = container.querySelector<HTMLElement>(".thread-supervised button");
  return row && [row.getAttribute("aria-pressed"), row.querySelector("small")?.textContent];
};
const OFF = ["false", "Off · edits on the branch don't ask"];
const ON = ["true", "On · Copilot asks before each edit"];

it("turns Supervised on for a draft from the + menu, and starts the thread with it", async () => {
  await go("#service/partition");
  await click(buttonNamed("New thread in partition"));
  expect(container.querySelector(".thread-composer")?.textContent).not.toMatch(
    /Supervised|Auto-accept/,
  );
  await click(buttonNamed("Add context"));
  expect(supervised()).toEqual(OFF);
  await click(buttonNamed(/^Supervised/));
  expect(supervised()).toBeNull();
  await click(buttonNamed("Add context"));
  expect(supervised()).toEqual(ON);
  await click(buttonNamed("Add context"));
  await type("Fix it");
  await click(buttonNamed("Send"));
  expect(host.sent("thread.start").at(-1)?.payload).toMatchObject({ accessMode: "supervised" });
});

it("starts a thread with no choice of its own when Supervised was left alone", async () => {
  await go("#service/partition");
  await click(buttonNamed("New thread in partition"));
  await type("Fix it");
  await click(buttonNamed("Send"));
  expect(host.sent("thread.start").at(-1)?.payload).not.toHaveProperty("accessMode");
});

it("turns Supervised on and off in a thread from the keyboard, and says when the host did not take it", async () => {
  host.addThread("t1", { scope: "partition", title: "Why is it red?" }, "Open");
  await act(async () => host.relist());
  await go("#thread/t1");
  const toggle = async () => {
    await click(buttonNamed("Add context"));
    await press("ArrowUp");
    await press("Enter");
  };
  await toggle();
  expect(host.sent("thread.access").map(({ payload }) => payload)).toEqual([
    { threadId: "t1", accessMode: "supervised" },
  ]);
  expect(host.sent("thread.send")).toEqual([]);
  await click(buttonNamed("Add context"));
  expect(supervised()).toEqual(ON);
  await click(buttonNamed("Add context"));
  await toggle();
  expect(host.sent("thread.access").at(-1)?.payload).toEqual({
    threadId: "t1",
    accessMode: "auto-accept-edits",
  });

  host.silent.add("thread.access");
  await toggle();
  await act(async () => host.fail(host.sent("thread.access").at(-1)?.id ?? ""));
  expect(notice()).toBe("Supervised did not change. Host request failed");
  await click(buttonNamed("Add context"));
  expect(supervised()).toEqual(OFF);
});

async function press(key: string) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  await act(async () => {
    container.querySelector("textarea")?.dispatchEvent(event);
  });
  return event;
}

it("moves focus and changes nothing on Tab in the + menu, on a page or on Supervised", async () => {
  host.addThread(
    "t1",
    { scope: "partition", title: "Why is it red?", accessMode: "supervised" },
    "Open",
  );
  await act(async () => host.relist());
  await go("#thread/t1");
  await click(buttonNamed("Add context"));
  expect((await press("Tab")).defaultPrevented).toBe(false);
  await press("ArrowUp");
  expect(container.querySelector(".thread-supervised [data-on]")).not.toBeNull();
  expect((await press("Tab")).defaultPrevented).toBe(false);
  expect(supervised()).toEqual(ON);
  expect(host.sent("thread.access")).toEqual([]);
  expect(host.sent("thread.chip")).toEqual([]);
  expect(chipLabels()).toEqual([]);

  const row = container.querySelector<HTMLElement>(".thread-supervised button");
  row?.focus();
  await act(async () => {
    row?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
  expect(supervised()).toBeNull();
  expect(document.activeElement).toBe(container.querySelector("textarea"));
});

it.each(["@", "@tod", "@zzzz", "text"])(
  "offers Supervised and every page from + after typing %s, and keeps the words",
  async (words) => {
    await go("#service/partition");
    await click(buttonNamed("New thread in partition"));
    await click(buttonNamed("Add context"));
    const every = pages();
    await click(buttonNamed("Add context"));
    await type(words);
    await click(buttonNamed("Add context"));
    expect(buttonNamed("Add context").getAttribute("aria-expanded")).toBe("true");
    expect(supervised()).toEqual(OFF);
    expect(pages()).toEqual(every);
    await click(buttonNamed("Add context"));
    expect(container.querySelector(".thread-menu")).toBeNull();
    expect(container.querySelector("textarea")?.value).toBe(words);
  },
);

it("keeps the open + menu whole when the caret moves into an @mention", async () => {
  await go("#service/partition");
  await click(buttonNamed("New thread in partition"));
  await type("@tod then stop");
  await click(buttonNamed("Add context"));
  const every = pages();
  const area = container.querySelector("textarea");
  await act(async () => {
    area?.setSelectionRange(4, 4);
    area?.dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowLeft", bubbles: true }));
  });
  expect(pages()).toEqual(every);
  expect(supervised()).toEqual(OFF);
});

it("still completes a place with Tab from an @mention", async () => {
  await go("#service/partition");
  await click(buttonNamed("New thread in partition"));
  await type("@tod");
  expect((await press("Tab")).defaultPrevented).toBe(true);
  expect(host.sent("thread.chip")).toHaveLength(1);
  expect(container.querySelector("textarea")?.value).toBe("");
});

it("offers no Supervised in an All services draft, which never has a branch", async () => {
  await go("#service/partition");
  await click(buttonNamed("New thread in partition"));
  await act(async () => threadStore.getState().setDraftScope("program"));
  await click(buttonNamed("Add context"));
  expect(pages().length).toBeGreaterThan(0);
  expect(supervised()).toBeNull();
});

it("continues a program answer in a scope it names, carrying the finding and its parent", async () => {
  const finding: ChipResult = {
    ok: true,
    id: "finding:p1",
    sweptAt: "2026-11-16T13:50:00Z",
    trimmed: false,
    bytes: 40,
    attachment: { name: "context:finding:p1", content: '{"id":"finding:p1","kind":"finding"}' },
  };
  host.chips.set(finding.id, finding);
  host.addThread("p1", { scope: "program", title: "Forks on 8.4" }, "Open");
  await act(async () => host.relist());
  await go("#thread/p1");
  const base = { threadId: "p1", at: 1 };
  await act(async () =>
    host.events("p1", [
      { ...base, sequence: 1, type: "thread.created", thread: { scope: "program" } },
      { ...base, sequence: 2, type: "message.sent", messageId: "m1", message: { prompt: "Who?" } },
      { ...base, sequence: 3, type: "turn.started", turnId: "u1", messageId: "m1" },
      {
        ...base,
        sequence: 4,
        type: "assistant.delta",
        turnId: "u1",
        text: "Search and legal pin 8.4, and the Template carries the bump. The deploy belongs in Environment. Storage does not.\n",
      },
      { ...base, sequence: 5, type: "turn.finished", turnId: "u1", outcome: "completed" },
    ]),
  );
  expect(all(".thread-continue button").map((button) => button.textContent)).toEqual([
    "legal",
    "Template",
    "Stack",
    "Another scope…",
  ]);

  await click(all(".thread-continue button")[0] as HTMLElement);
  expect(heading()).toBe("What do you want to do in legal ▾");
  expect(container.querySelector(".thread-chips")?.textContent).toContain("Finding · Forks on 8.4");
  await type("Bump it here.");
  await click(buttonNamed("Send"));
  expect(host.sent("thread.start").at(-1)?.payload).toMatchObject({
    scope: "legal",
    subject: "finding:p1",
    parent: "p1",
  });
  const sent = host.sent("thread.send").at(-1);
  if (sent?.type !== "thread.send") throw new Error("Nothing was sent");
  expect(sent.payload.message.attachments).toEqual([finding.attachment]);
});

it("holds a continuation whose finding did not pack, and a removed finding sends no parent", async () => {
  host.addThread("p1", { scope: "program", title: "Forks on 8.4" }, "Open");
  await act(async () => host.relist());
  const target = { subject: "finding:p1", label: "Finding · Forks on 8.4", parent: "p1" };
  await act(async () => threadStore.getState().startDraft("legal", target));
  await go("#thread/new");
  expect(notice()).toBe("No sweep has been saved.");
  await type("Bump it here.");
  await click(buttonNamed("Send"));
  expect([...host.sent("thread.start"), ...host.sent("thread.send")]).toEqual([]);
  expect(notice()).toBe(
    "Not sent: the finding this continues did not pack. No sweep has been saved.",
  );
  expect(container.querySelector("textarea")?.value).toBe("Bump it here.");

  host.chips.set("finding:p1", { ...PACKED, id: "finding:p1" });
  await act(async () => threadStore.getState().startDraft("legal", target));
  await act(async () => threadStore.getState().removeDraftChip());
  await type("Bump it here.");
  await click(buttonNamed("Send"));
  expect(host.sent("thread.start").at(-1)?.payload).toEqual({
    scope: "legal",
    title: "Bump it here.",
  });
});

it("counts a service's Waiting threads on its Threads tab, else its Working ones, of those the sidebar shows", async () => {
  for (const id of readPins()) if (services.includes(id)) unpin(id);
  await act(async () => pin("partition"));
  host.addThread("a", { scope: "partition", title: "A" }, "Working");
  host.addThread("b", { scope: "partition", title: "B" }, "Waiting on you");
  host.addThread("c", { scope: "partition", title: "C" }, "Open");
  host.addThread("d", { scope: "partition", title: "D" }, "Settled");
  host.addThread("e", { scope: "legal", title: "E" }, "Working");
  await act(async () => host.relist());
  await go("#service/partition");
  const tab = () => container.querySelector('[role="tab"][data-tab="threads"]')?.textContent;
  const sidebar = () =>
    all("#app-sidebar [data-nested] .sidebar-thread").filter(
      ({ dataset }) =>
        ["a", "b", "c", "d"].includes(dataset.threadRow ?? "") &&
        ["Working", "Waiting on you"].includes(dataset.status ?? ""),
    ).length;
  const tone = () =>
    container
      .querySelector('[role="tab"][data-tab="threads"] .service-tab-count')
      ?.getAttribute("data-tone");
  expect(sidebar()).toBe(2);
  expect(tab()).toBe("Threads1");
  expect(tone()).toBe("warn");

  host.statuses.set("c", "Working");
  await act(async () => host.relist());
  expect(sidebar()).toBe(3);
  expect(tab()).toBe("Threads1");

  host.statuses.set("b", "Working");
  await act(async () => host.relist());
  expect(tab()).toBe("Threads3");
  expect(tone()).toBeNull();

  await click(
    container.querySelector<HTMLElement>('[role="tab"][data-tab="threads"]') as HTMLElement,
  );
  expect(all("[data-service-thread] .yours-what").map((row) => row.textContent)).toEqual([
    "A",
    "B",
    "C",
  ]);
  expect(container.querySelector("[data-thread-fold] .yours-where")?.textContent).toBe("1 thread");
});

const openFork = "upstream:open:storage";
const openMr = "mr:osdu/platform/system/storage!1227";
const memberId = "sync-run:indexer";
const queueFork = "upstream:queued:search";

async function upstreamRow(id: string, lens: "fork" | "change" = "fork") {
  await act(async () => upstreamSession.setState({ stage: "open", lens }));
  await go("#upstream");
  await act(async () => setOpenSelection(null));
  await click(all(`[data-upstream-row="${id}"] .yours-head-button`)[0] as HTMLElement);
}

it("starts from an exact opened Upstream row and carries it from Find in Program", async () => {
  await upstreamRow(openFork);
  const target = {
    subject: openFork,
    scope: "storage",
    label: "storage · Open upstream",
    origin: "Started from Upstream",
  };
  expect(threadStore.getState().target).toEqual(target);
  await click(askAbout() as HTMLElement);
  expect(threadStore.getState().draft).toMatchObject({
    scope: "storage",
    subject: { id: openFork, label: "storage · Open upstream" },
    origin: "Started from Upstream",
    from: { label: "Upstream", route: { kind: "upstream" } },
  });
  await act(async () => {
    goBack();
    await vi.waitFor(() => expect(window.location.hash).toBe("#upstream"));
  });
  expect(threadStore.getState().target).toEqual(target);
  await askFind("What is open upstream for storage?");
  expect(heading()).toBe("What do you want to do in All services ▾");
  expect(threadStore.getState().draft).toMatchObject({
    scope: "program",
    subject: { id: openFork },
    text: "What is open upstream for storage?",
  });
  expect(host.sent("thread.chip").map(({ payload }) => payload)).toEqual([
    { id: openFork },
    { id: openFork },
  ]);
  expect([...host.sent("thread.start"), ...host.sent("thread.send")]).toEqual([]);
});

it("matches only the MR row's own request and each Upstream row's own subject", async () => {
  host.addThread(
    "mr-thread",
    { scope: "storage", title: "Read the request", subject: openMr },
    "Open",
  );
  host.addThread(
    "fork-thread",
    { scope: "storage", title: "Read the fork", subject: openFork },
    "Settled",
  );
  await act(async () => host.relist());
  await upstreamRow(openFork);
  expect(askAbout()?.textContent).toContain("Read the fork");
  await act(async () => setOpenSelection(null));
  await upstreamRow(openMr, "change");
  expect(askAbout()?.textContent).toContain("Read the request");

  const url = threadStore.getState().target?.urls?.[0];
  if (!url) throw new Error("The opened MR has no own request link");
  await act(async () => {
    const threads = threadStore.getState().threads?.filter(({ id }) => id !== "mr-thread") ?? [];
    threadStore.setState({
      threads: [
        ...threads,
        {
          ...summary("url-thread"),
          thread: {
            scope: "storage",
            title: "Owns the request URL",
            request: {
              forge: "gitlab",
              repository: "osdu/platform/system/storage",
              requestNumber: 1227,
              url: url.replace("/-/merge_requests/", "/merge_requests/"),
            },
          },
        },
      ],
    });
  });
  expect(askAbout()?.textContent).toContain("Owns the request URL");
  const owners = threadStore.getState().threads;
  await act(async () =>
    threadStore.setState({ threads: owners?.filter(({ id }) => id !== "fork-thread") ?? [] }),
  );
  await act(async () => setOpenSelection(null));
  await upstreamRow(openFork);
  expect(askAbout()?.classList.contains("ask-about--owned")).toBe(false);
  await act(async () => threadStore.setState({ threads: owners }));
  expect(askAbout()?.textContent).toContain("Read the fork");

  const snapshot = watchStore.getState().snapshot;
  if (!snapshot) throw new Error("No sweep");
  const body = {
    ...snapshot.body,
    tree: snapshot.body.tree.filter(({ id }) => id !== "service:storage"),
  };
  await act(async () => watchStore.setState({ snapshot: { ...snapshot, body } }));
  expect(askAbout()?.textContent).toContain("Read the fork");
  await act(async () => threadStore.setState({ threads: [] }));
  expect(askAbout()).toBeNull();
  expect(threadStore.getState().target).toBeNull();
});

it("does not attach an unproved Today alias or its PR pill, and Find on a shared row has no target", async () => {
  const body = loadFixture("snapshot-1106.json");
  const stage = body.upstreamPlace?.stages.queued;
  if (!stage) throw new Error("Fixture has no queue");
  const requestUrl = "https://github.com/Azure/osdu-spi-search/pull/77";
  stage.fork.sections = [
    {
      id: "moving",
      label: "Automation",
      rows: [
        {
          id: queueFork,
          ids: ["gate1:search"],
          groups: [{ id: "changes", items: [{ id: "commit:search:1", title: "A queued commit" }] }],
          icon: "upstream",
          where: { fork: "search" },
          what: "Changes coming in",
          status: [],
          also: [{ kind: "pr", label: "PR #77", url: requestUrl }],
        },
        {
          id: "upstream:queued:current",
          icon: "upstream",
          where: { fork: "search" },
          what: "Upstream sync",
          status: [],
          rest: "2 waiting",
        },
      ],
    },
  ];
  await act(async () => {
    watchStore.setState({ snapshot: { body, cursor: body.cursor } });
    upstreamSession.setState({ stage: "queued", lens: "fork" });
  });
  host.addThread(
    "member-owner",
    { scope: "search", title: "Owns Today", subject: "gate1:search" },
    "Open",
  );
  host.addThread(
    "pr-owner",
    {
      scope: "search",
      title: "Owns PR #77",
      request: {
        forge: "github",
        repository: "Azure/osdu-spi-search",
        requestNumber: 77,
        url: requestUrl,
      },
    },
    "Open",
  );
  await act(async () => host.relist());
  await go("#upstream");
  await act(async () => setOpenSelection({ kind: "item", id: "commit:search:1" }));
  expect(threadStore.getState().target).toEqual({
    subject: queueFork,
    label: "search · Queued",
    scope: "search",
    origin: "Started from Upstream",
  });
  expect(askAbout()?.classList.contains("ask-about--owned")).toBe(false);
  await click(
    all('[data-upstream-row="upstream:queued:current"] .yours-head-button')[0] as HTMLElement,
  );
  expect(threadStore.getState().target).toBeNull();
  await askFind("Is the queue clear across the fleet?");
  expect(threadStore.getState().draft).toMatchObject({ scope: "program" });
  expect(threadStore.getState().draft?.subject).toBeUndefined();
  expect(host.sent("thread.chip")).toEqual([]);
});

it.each([
  [memberId, "queued", "indexer", "indexer · sync failed"],
  [openFork, "open", "storage", "storage · Open upstream"],
] as const)(
  "keeps Evidence, Back and Escape on the opened row %s",
  async (id, stage, scope, label) => {
    const body = loadFixture("snapshot-1106.json");
    if (id === memberId) {
      const queued = body.upstreamPlace?.stages.queued;
      const specimen = queued && body.upstreamPlace?.stages.open.fork.sections[0]?.rows[0];
      if (!queued || !specimen) throw new Error("Fixture has no Upstream row");
      body.briefing.lines = lines;
      body.briefing.focus = items.map((item) => ({
        ...item,
        attention: "interrupt",
        owned: false,
      }));
      body.briefing.rest = [];
      queued.fork.sections = [
        {
          id: "blocked",
          label: "Blocked",
          rows: [{ ...specimen, id, where: { fork: scope } }],
        },
      ];
    }
    await act(async () => {
      watchStore.setState({ snapshot: { body, cursor: body.cursor } });
      upstreamSession.setState({ stage, lens: "fork" });
    });
    await go("#upstream");
    const opener = all(`[data-upstream-row="${id}"] .yours-head-button`)[0];
    if (!opener) throw new Error("Fixture has no opener");
    await click(opener);
    const target = threadStore.getState().target;
    expect(target).toMatchObject({ subject: id, label, scope, origin: "Started from Upstream" });
    if (id === memberId) {
      expect(target).toEqual({ ...askTarget(halted), origin: "Started from Upstream" });
    }
    await act(async () => openEvidence());
    expect(new URLSearchParams(window.location.hash.split("?")[1]).get("sel")).toBe(
      id === memberId ? "item~sync-run:indexer" : null,
    );
    await click(all("[data-evidence-back]")[0] as HTMLElement);
    expect(threadStore.getState().target).toEqual(target);
    all(`[data-upstream-row="${id}"] .yours-head-button`)[0]?.focus();
    await act(async () =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })),
    );
    expect(all("[data-upstream-row][data-open]")).toHaveLength(0);
    expect(threadStore.getState().target).toBeNull();
    expect(document.activeElement).toBe(all(`[data-upstream-row="${id}"] .yours-head-button`)[0]);
  },
);

it.each(["theme:port", "mr:osdu/platform/system/storage!1248"])(
  "opens an existing thread on %s with the saved chip after the row is gone",
  async (subject) => {
    const body = loadFixture("snapshot-1106.json");
    delete body.upstreamPlace;
    body.briefing.themes = [];
    await act(async () => watchStore.setState({ snapshot: { body, cursor: body.cursor } }));
    host.addThread(
      "saved",
      { scope: "storage", title: "Saved Upstream thread", subject },
      "Settled",
    );
    await act(async () => host.relist());
    await go("#thread/saved");
    const savedChip = { id: subject, sweptAt: "2026-11-05T14:02:00.133Z" };
    const message = {
      prompt: "What was open?",
      attachments: [{ name: `context:${subject}`, content: JSON.stringify(savedChip) }],
    };
    await act(async () =>
      host.events("saved", [
        {
          threadId: "saved",
          at: 1,
          sequence: 1,
          type: "thread.created",
          thread: { scope: "storage", subject },
        },
        { threadId: "saved", at: 2, sequence: 2, type: "message.sent", messageId: "m1", message },
      ]),
    );
    expect(container.textContent).toContain("What was open?");
    expect(threadStore.getState().events.saved).toContainEqual(
      expect.objectContaining({ message }),
    );
    expect(host.sent("thread.chip")).toEqual([]);
  },
);

describe("threads in the sidebar", () => {
  /** The threads drawn under a group's row, up to the next group's row. */
  const under = (key: string) => {
    const ids: string[] = [];
    let item = container
      .querySelector(`#app-sidebar [data-sidebar-row="${key}"]`)
      ?.closest("li")?.nextElementSibling;
    for (; item?.classList.contains("thread-item"); item = item.nextElementSibling) {
      const row = item.querySelector<HTMLElement>("[data-thread-row]");
      ids.push(row?.dataset.threadRow ?? item.getAttribute("title") ?? "");
    }
    return ids;
  };
  const other = () =>
    all('#app-sidebar [aria-label="Other threads"] .thread-item').map(
      (item) =>
        item.querySelector<HTMLElement>("[data-thread-row]")?.dataset.threadRow ??
        item.getAttribute("title"),
    );
  const sub = (id: string) =>
    container.querySelector(`#app-sidebar [data-thread-row="${id}"] .sidebar-thread-sub`)
      ?.textContent;
  const groupRow = (key: string) =>
    container.querySelector<HTMLElement>(`#app-sidebar [data-sidebar-row="${key}"]`) as HTMLElement;
  const key = (target: HTMLElement, init: KeyboardEventInit) =>
    act(async () => {
      target.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
      );
    });

  beforeEach(() => {
    localStorage.removeItem(COLLAPSE_STORAGE_KEY);
    for (const id of readPins()) unpin(id);
  });

  it("nests a service thread under its service, even one begun on Upstream, and before the first sweep", async () => {
    host.addThread("s1", { scope: "partition", title: "Sync?", startedOn: "upstream" }, "Open");
    await act(async () => host.relist());
    expect(under("service/partition")).toEqual(["s1"]);
    expect(under("upstream")).toEqual([]);
    expect(sub("s1")).toBeUndefined();

    await act(async () => watchStore.setState({ snapshot: null }));
    expect(under("service/partition")).toEqual(["s1"]);
    expect(other()).toEqual([]);
  });

  it("nests Program, Template and Stack threads under Today, and one started on Upstream under Upstream after a reload", async () => {
    host.addThread("p", { scope: "program", title: "P" }, "Open", { updatedAt: 4 });
    host.addThread("t", { scope: "template", title: "T" }, "Open", { updatedAt: 3 });
    host.addThread("e", { scope: "environment", title: "E" }, "Open", { updatedAt: 2 });
    host.addThread("u", { scope: "program", title: "U", startedOn: "upstream" }, "Open");
    await act(async () => host.relist());
    for (const root of roots) await act(async () => root.unmount());
    threadStore.setState(initialThreads, true);
    roots = [createRoot(container)];
    await act(async () => roots[0]?.render(<Shell />));
    await act(async () => host.relist());

    expect(under("today")).toEqual(["p", "t", "e"]);
    expect(under("upstream")).toEqual(["u"]);
    expect(["p", "t", "e", "u"].map(sub)).toEqual([undefined, "Template", "Stack", "Program"]);
    expect(other()).toEqual([]);
  });

  it("puts a thread that can't be read under Other threads, shown only while it holds one", async () => {
    host.addThread("s1", { scope: "partition", title: "Sync?" }, "Open");
    await act(async () => host.relist());
    expect(container.querySelector('#app-sidebar [aria-label="Other threads"]')).toBeNull();

    host.addThread("x", { scope: "partition" }, "Can't be read");
    await act(async () => host.relist());
    expect(other()).toEqual(["x"]);
    expect(under("service/partition")).toEqual(["s1"]);

    host.statuses.set("s1", "Settled");
    await act(async () => host.relist());
    expect(other()).toEqual(["x"]);
    expect(groupRow("service/partition")).toBeNull();
  });

  it("folds the open group's row on a second click, keeping only the threads that need the operator", async () => {
    await act(async () => pin("partition"));
    const states: [string, Status, Partial<ThreadSummary>][] = [
      ["waiting", "Waiting on you", {}],
      ["working", "Working", {}],
      ["done-unread", "Open", { lastOutcome: "completed", unread: true }],
      ["done-read", "Open", { lastOutcome: "completed" }],
      ["stopped-unread", "Open", { lastOutcome: "stopped", unread: true }],
      ["stopped-read", "Open", { lastOutcome: "stopped" }],
      ["cancelled-read", "Open", { lastOutcome: "cancelled" }],
      ["failed", "Open", { lastOutcome: "failed" }],
      ["no-turn", "Open", {}],
      ["unreadable", "Can't be read", {}],
      ["settled", "Settled", { lastOutcome: "completed" }],
    ];
    for (const [at, [id, status, detail]] of states.entries())
      host.addThread(id, { scope: "partition", title: id }, status, {
        updatedAt: 100 - at,
        ...detail,
      });
    await act(async () => host.relist());
    const open = states.slice(0, 9).map(([id]) => id);
    expect(under("service/partition")).toEqual(open);

    await click(groupRow("service/partition"));
    expect(window.location.hash).toBe("#service/partition");
    expect(groupRow("service/partition").getAttribute("aria-expanded")).toBe("true");
    expect(under("service/partition")).toEqual(open);

    await click(groupRow("service/partition"));
    expect(groupRow("service/partition").getAttribute("aria-expanded")).toBe("false");
    expect(under("service/partition")).toEqual([
      "waiting",
      "working",
      "done-unread",
      "stopped-unread",
      "failed",
    ]);
    expect(other()).toEqual(["unreadable"]);

    await click(groupRow("today"));
    expect(under("service/partition")).toHaveLength(5);
    await click(groupRow("service/partition"));
    expect(under("service/partition")).toEqual(open);
  });

  it("keeps the thread open in the centre in a folded group when its turn finishes", async () => {
    host.addThread("w", { scope: "partition", title: "W" }, "Working");
    await act(async () => host.relist());
    await go("#thread/w");
    await key(groupRow("service/partition"), { key: "ArrowLeft" });
    expect(groupRow("service/partition").getAttribute("aria-expanded")).toBe("false");

    host.addThread("w", { scope: "partition", title: "W" }, "Open", { lastOutcome: "completed" });
    await act(async () => host.relist());
    expect(under("service/partition")).toEqual(["w"]);

    await go("#today");
    expect(under("service/partition")).toEqual([]);
  });

  it("keeps a keyboard-focused thread in a folded group while it has focus, apart from what is open", async () => {
    host.addThread("w", { scope: "partition", title: "W" }, "Working");
    await act(async () => host.relist());
    await key(groupRow("service/partition"), { key: "ArrowLeft" });
    const row = () => container.querySelector<HTMLElement>('#app-sidebar [data-thread-row="w"]');
    await act(async () => row()?.focus());

    host.addThread("w", { scope: "partition", title: "W" }, "Open", { lastOutcome: "completed" });
    await act(async () => host.relist());
    expect(window.location.hash).toBe("#today");
    expect(under("service/partition")).toEqual(["w"]);
    expect(document.activeElement).toBe(row());

    await act(async () => groupRow("today").focus());
    expect(under("service/partition")).toEqual([]);
  });

  it("opens a Can't-be-read row's Delete menu from the keyboard without opening the thread", async () => {
    host.addThread("x", { scope: "partition" }, "Can't be read");
    await act(async () => host.relist());
    const button = () =>
      container.querySelector<HTMLElement>(
        '#app-sidebar [aria-label="Other threads"] .thread-item button',
      ) as HTMLElement;
    for (const init of [{ key: "F10", shiftKey: true }, { key: "ContextMenu" }]) {
      await act(async () => button().focus());
      expect(document.activeElement).toBe(button());
      await key(button(), init);
      expect(
        [...document.querySelectorAll('[data-thread-menu="x"] [role="menuitem"]')].map(
          ({ textContent }) => textContent,
        ),
      ).toEqual(["Delete"]);
      await act(async () =>
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
      );
      expect(document.querySelector('[data-thread-menu="x"]')).toBeNull();
    }
    await key(button(), { key: "Enter" });
    await act(async () => button().click());
    expect(window.location.hash).toBe("#today");
  });

  it("folds with ← and unfolds with → on a group, opens it with Enter, and opens a thread's menu with Shift+F10", async () => {
    host.addThread("p", { scope: "program", title: "P" }, "Open", { lastOutcome: "completed" });
    await act(async () => host.relist());
    await go("#service/partition");
    const today = groupRow("today");
    expect(today.getAttribute("aria-expanded")).toBe("true");
    await key(today, { key: "ArrowLeft" });
    expect(today.getAttribute("aria-expanded")).toBe("false");
    expect(under("today")).toEqual([]);
    await key(today, { key: "ArrowRight" });
    expect(under("today")).toEqual(["p"]);
    await key(today, { key: "ArrowLeft" });
    await key(today, { key: "Enter" });
    expect(window.location.hash).toMatch(/^#today/);
    expect(under("today")).toEqual(["p"]);

    const thread = container.querySelector<HTMLElement>('#app-sidebar [data-thread-row="p"]');
    await key(thread as HTMLElement, { key: "F10", shiftKey: true });
    expect(
      [...document.querySelectorAll('[data-thread-menu="p"] [role="menuitem"]')].map(
        ({ textContent }) => textContent,
      ),
    ).toEqual(["Open", "Settle"]);
  });
});
