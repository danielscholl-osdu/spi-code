// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import { beforeAll, expect, it, vi } from "vitest";
import { type Bead, modelTracker } from "./factory-dashboard/model.js";
import { parseExport, parseReady } from "./factory-dashboard/read.js";

const file = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const model = modelTracker({
  readAt: "2026-12-20T15:00:00Z",
  issues: parseExport(file("fixtures/factory-dashboard/export.jsonl")),
  ready: parseReady(file("fixtures/factory-dashboard/ready.json")),
});
const epic = model.epics.find(({ id }) => id === "demo-cor");
const bead = model.beads["demo-cor.3"] as Bead;
if (!epic || !bead) throw new Error("the recorded tracker changed");

const $ = <T extends Element>(selector: string) => {
  const found = document.querySelector<T>(selector);
  if (!found) throw new Error(`nothing on the page matches ${selector}`);
  return found;
};

beforeAll(async () => {
  for (let index = 0; index < 90; index++) {
    const id = `demo-cor.many${index}`;
    model.beads[id] = { ...bead, id, code: `cor.many${index}`, title: "Trims the M7 reader" };
    epic.beads.push(id);
  }
  epic.counts = { ...epic.counts, flight: (epic.counts.flight ?? 0) + 90 };
  model.epics.push({ ...epic, id: "demo-m7", code: "M7", title: "M7 Finish", state: "closed" });
  document.body.innerHTML = /<body>([\s\S]*)<script/.exec(
    file("factory-dashboard/page.html"),
  )?.[1] as string;
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(model)));
  vi.stubGlobal("scrollTo", () => {});
  // A name the type check does not follow: the page is untyped JavaScript.
  const page: string = "./factory-dashboard/page.js";
  await import(page);
  await vi.waitFor(() => $("#view h2"));
});

it("draws a bar, not text, for an epic with more beads than its squares hold", () => {
  const bar = $(".parts.tall");
  expect(bar.textContent).toBe("");
  expect([...bar.children].map(({ className }) => className)).toContain("s-flight");
});

it("finds an epic by its code in either case, ahead of open beads that mention it", () => {
  for (const typed of ["M7", "m7"]) {
    $<HTMLInputElement>("#find").value = typed;
    $("#find").dispatchEvent(new Event("input"));
    expect($("#hits button .code").textContent, typed).toBe("M7");
  }
});

it("closes a bead's drawer when its epic link leads to the page already open", async () => {
  location.hash = `#epic=${epic.id}`;
  await vi.waitFor(() => expect($("#view h2").textContent).toContain(epic.title));
  $<HTMLButtonElement>("#view .squares button").click();
  const drawer = $<HTMLDialogElement>("#drawer");
  expect(drawer.open).toBe(true);
  $<HTMLAnchorElement>("#drawer .facts a").click();
  expect(drawer.open).toBe(false);
});
