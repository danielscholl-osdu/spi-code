// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import type { Exemption, Home, Reach } from "../../app/reachability.test-helper.js";

const quote = (value: string) => JSON.stringify(value);
const number = (text: string) => /\d+/.exec(text)?.[0] ?? "";
const PR_TARGET: Readonly<Record<string, string>> = {
  "older target": "older",
  "target not read": "unread",
};

/** The Template tab's rollout stages, fork positions, batch and osdu-spi runs not read whole, as drawn there. */
export function templateTabCases(snapshot: ViewSnapshot, home: Home): Reach[] {
  const places = snapshot.briefing.places ?? [];
  const index = places.findIndex(({ place }) => place === "engineering");
  const visual = places[index]?.visual;
  if (visual?.kind !== "rollout") return [];
  const cases: Reach[] = [];
  const add = (pointer: string, value: unknown, selector: string, extra: Partial<Reach> = {}) => {
    cases.push({ pointer, value: String(value), home, selector, ...extra });
  };
  const base = `/briefing/places/${index}/visual`;
  const { projection, runs } = visual;
  if (projection) {
    const position = (service: string) => `.rollout-position [data-fork=${quote(service)}]`;
    const row = (element: Element) => element.closest(".rollout-position");
    const distance = (element: Element) =>
      element.closest(".rollout-position-forks")?.getAttribute("data-behind") ?? "";
    projection.forks.forEach((fork, at) => {
      const pointer = `${base}/projection/forks/${at}`;
      const rung = `.rollout-rung [data-rung=${quote(fork.service)}]`;
      add(`${pointer}/service`, fork.service, `${rung} b`);
      add(`${pointer}/stage`, fork.stage, rung, { attribute: "data-stage" });
      if (fork.detail) add(`${pointer}/detail`, fork.detail, `${rung} [data-field="detail"]`);
      if (fork.prTarget && fork.prTarget !== "current")
        add(`${pointer}/prTarget`, fork.prTarget, `${rung} [data-field="pr-target"]`, {
          read: (element) => PR_TARGET[element.textContent ?? ""] ?? "",
        });
      if (fork.behind !== undefined)
        add(`${pointer}/behind`, fork.behind, position(fork.service), {
          read: distance,
        });
      if (fork.adopted)
        add(`${pointer}/adopted`, fork.adopted.slice(0, 7), position(fork.service), {
          read: (element) => row(element)?.querySelector("code")?.textContent ?? "",
          partial: { tail: fork.adopted.slice(7), reason: "a marker shows its short SHA" },
        });
    });
    projection.groups.forEach((group, at) => {
      const pointer = `${base}/projection/groups/${at}`;
      const li = `.rollout-position[data-group="${at}"]`;
      group.services.forEach((service, n) => {
        add(`${pointer}/services/${n}`, service, `${li} [data-fork=${quote(service)}]`);
      });
      const [first] = group.services;
      if (group.adopted)
        add(`${pointer}/adopted`, group.adopted.slice(0, 7), `${li} code`, {
          partial: { tail: group.adopted.slice(7), reason: "a marker shows its short SHA" },
        });
      if (group.behind !== undefined && first)
        add(`${pointer}/behind`, group.behind, `${li} [data-fork=${quote(first)}]`, {
          read: distance,
        });
    });
    const { batch } = projection;
    const line = ".rollout-batch";
    add(`${base}/projection/batch/state`, batch.state, line, { attribute: "data-state" });
    if (batch.state !== "unavailable") {
      if (batch.label)
        add(`${base}/projection/batch/label`, batch.label, `${line} [data-field="label"]`);
      add(`${base}/projection/batch/count`, batch.count, `${line} strong`, {
        read: (element) => number(element.textContent ?? ""),
      });
    }
    if (batch.reason && batch.state !== "ready")
      add(`${base}/projection/batch/reason`, batch.reason, `${line} [data-field="reason"]`);
    batch.targets.forEach((target, at) => {
      add(`${base}/projection/batch/targets/${at}`, target, line, {
        attribute: "title",
        contains: true,
      });
    });
    if (batch.unreadTargets)
      add(
        `${base}/projection/batch/unreadTargets`,
        batch.unreadTargets,
        `${line} [data-field="unread"]`,
        { read: (element) => number(element.textContent ?? "") },
      );
    if (batch.excludedUnread)
      add(
        `${base}/projection/batch/excludedUnread`,
        batch.excludedUnread,
        `${line} [data-field="excluded"]`,
        { read: (element) => number(element.textContent ?? "") },
      );
  }
  if (runs?.state === "not-read" || runs?.state === "partial")
    add(`${base}/runs/state`, runs.state, '.template-own [data-own="runs"]', {
      attribute: "data-state",
    });
  return cases;
}

const engineering = (
  _value: unknown,
  { pointer, snapshot }: { pointer: string; snapshot: Pick<ViewSnapshot, "briefing"> },
) => snapshot.briefing.places?.[Number(pointer.split("/")[3])]?.place === "engineering";
const batchOf = (snapshot: Pick<ViewSnapshot, "briefing">, pointer: string) => {
  const visual = snapshot.briefing.places?.[Number(pointer.split("/")[3])]?.visual;
  return visual?.kind === "rollout" ? visual.projection?.batch : undefined;
};

/** What the Template tab leaves undrawn of core's projection, each with its reason. */
export const TEMPLATE_TAB_EXEMPTIONS: Readonly<Record<string, Exemption>> = {
  "template-tab-rollout-projection": {
    patterns: [
      "/briefing/places/#/visual/projection/stages/#/service",
      "/briefing/places/#/visual/projection/stages/#/stage",
      "/briefing/places/#/visual/projection/stages/#/note",
      "/briefing/places/#/visual/projection/gates/#/service",
      "/briefing/places/#/visual/projection/gates/#/gates/#",
      "/briefing/places/#/visual/projection/move/next",
      "/briefing/places/#/visual/projection/move/headline",
      "/briefing/places/#/visual/projection/move/line",
      "/briefing/places/#/visual/projection/move/count",
      "/briefing/places/#/visual/projection/move/forks/#",
      "/briefing/places/#/visual/projection/move/atLeast",
      "/briefing/places/#/visual/projection/move/status/n",
      "/briefing/places/#/visual/projection/move/status/word",
      "/briefing/places/#/visual/projection/move/status/atLeast",
    ],
    reason:
      "spicode-0dp0.6: core now fills the rollout's stage, gate and move projection; the window bead draws the move card from it",
    when: engineering,
    pending: true,
  },
  "template-tab-batch-membership": {
    patterns: [
      "/briefing/places/#/visual/projection/forks/#/nextBatch",
      "/briefing/places/#/visual/projection/batch/verb",
    ],
    reason:
      "spicode-fs6m.7: the batch line names Sync all forks and lists its targets; a fork's own flag and the one verb add nothing to it",
    when: engineering,
  },
  "template-tab-batch-unavailable": {
    patterns: [
      "/briefing/places/#/visual/projection/batch/label",
      "/briefing/places/#/visual/projection/batch/count",
    ],
    reason:
      "spicode-fs6m.7: with no batch to dispatch, the line says so and why; it names no action and no count",
    when: (value, leaf) =>
      engineering(value, leaf) && batchOf(leaf.snapshot, leaf.pointer)?.state === "unavailable",
  },
  "template-tab-batch-none-unread": {
    patterns: ["/briefing/places/#/visual/projection/batch/unreadTargets"],
    reason: "spicode-fs6m.7: the batch line names unread targets only when there are some",
    when: (value, leaf) => engineering(value, leaf) && value === 0,
  },
  "template-tab-batch-none-left-out": {
    patterns: ["/briefing/places/#/visual/projection/batch/excludedUnread"],
    reason:
      "spicode-fs6m.7: the batch line names unread forks it leaves out only when there are some",
    when: (value, leaf) => engineering(value, leaf) && value === 0,
    pending: true,
  },
  "template-tab-pr-target-current": {
    patterns: ["/briefing/places/#/visual/projection/forks/#/prTarget"],
    reason: "spicode-fs6m.7: an open PR on the current target is the PR open stage, with no note",
    when: (value, leaf) => engineering(value, leaf) && value === "current",
    pending: true,
  },
  "template-tab-runs-in-actions": {
    patterns: [
      "/briefing/places/#/visual/runs/state",
      ...["id", "workflow", "title", "status", "result", "at", "url"].map(
        (field) => `/briefing/places/#/visual/runs/rows/#/${field}`,
      ),
    ],
    reason:
      "spicode-0dp0.12 (T16): osdu-spi's runs are in the repository menu's Actions; only a list not read whole draws a Backlog line",
    when: (value, leaf) =>
      engineering(value, leaf) &&
      (leaf.pointer.includes("/rows/") || value === "read" || value === "empty"),
    pending: true,
  },
  "template-tab-runs-read": {
    patterns: [
      ...[
        "source",
        "object",
        "observedAt",
        "completeness/kind",
        "completeness/reason",
        "completeness/read",
        "completeness/total",
        "failure",
        "retainedFrom",
        "inferred",
        "area",
      ].map((field) => `/briefing/places/#/visual/runs/read/${field}`),
    ],
    reason:
      "spicode-fs6m.7: the runs line says partial or not read from its state; the read record behind it is Evidence's",
    when: engineering,
    pending: true,
  },
};
