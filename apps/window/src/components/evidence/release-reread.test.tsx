// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import {
  AREAS,
  type AreaEnvelope,
  type Envelope,
  type ReadRecord,
  type SweepProgress,
  SweepProgressSchema,
  ViewSnapshotSchema,
} from "@spi-code/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sweepSegment } from "../capsule/sweep.js";
import { SweepEvidence } from "./EvidenceTab.js";
import type { SweepLineSnapshot } from "./SweepLine.js";

/** The host's second sweep, 14 h after the first, as packages/host's release-freshness test records it. */
const recorded = JSON.parse(
  readFileSync("apps/window/src/components/evidence/fixtures/release-reread.json", "utf8"),
) as { now: string; snapshot: { sweptAt: string; provenance: unknown; reads: ReadRecord[] } };
const HOUR = 3_600_000;
const read = Date.parse(recorded.now);
const now = read + 3_000;

type Body = SweepLineSnapshot & { reads: readonly ReadRecord[] };

function sweep(): { body: Body; progress: SweepProgress } {
  const { sweptAt, provenance, reads } = recorded.snapshot;
  const areas: AreaEnvelope[] = AREAS.map((area) => ({
    area,
    envelope: {
      source: area,
      state: "fresh",
      observedAt: sweptAt,
      completeness: { kind: "complete" },
    },
  }));
  return {
    body: {
      sweptAt,
      briefing: { nextSyncAt: new Date(read + 5 * HOUR).toISOString() },
      areas,
      provenance: ViewSnapshotSchema.shape.provenance.parse(provenance),
      reads,
    },
    progress: SweepProgressSchema.parse((recorded as unknown as { progress: unknown }).progress),
  };
}

/** Release lines skipped as not due, their last read `hours` before this sweep and now stale. */
function notDue(hours: number): { body: Body; progress: SweepProgress } {
  const { body, progress } = sweep();
  const observedAt = new Date(read - hours * HOUR).toISOString();
  return {
    body: {
      ...body,
      provenance: body.provenance.map((entry) => ({
        ...entry,
        envelope: { ...entry.envelope, state: "stale", observedAt } as Envelope,
      })),
    },
    progress: {
      ...progress,
      sources: progress.sources.map((source) => ({
        source: source.source,
        state: "skipped",
        endedAt: recorded.now,
        code: "cadence",
        reason: "not due",
      })),
    },
  };
}

async function render(node: ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(node));
  return {
    container,
    async cleanup() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

/** Release lines as Evidence and the footer sweep show them. */
async function shown({ body, progress }: { body: Body; progress: SweepProgress }) {
  const view = await render(
    <SweepEvidence snapshot={body} sweep={null} completed={progress} now={now} />,
  );
  const { container } = view;
  const row = container.querySelector('.sweep-row[data-source="releases"]');
  const result = {
    evidence: [row?.getAttribute("data-tone"), row?.querySelector(".sweep-outcome")?.textContent],
    line: container.querySelector('[data-evidence="sweep"] .evidence-line')?.textContent,
    header: sweepSegment(body, null, null, now).sentence,
  };
  await view.cleanup();
  return result;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("shows Release lines read by this sweep as read just now in Evidence and the header", async () => {
  const view = await shown(sweep());
  expect(view.evidence).toEqual(["ok", "read · <1\u00a0s"]);
  expect(view.line).toBe("all fresh");
  expect(view.header).not.toContain("stale");
});

it("still calls Release lines stale when a sweep skips them and their last read is over two hours old", async () => {
  const view = await shown(notDue(14));
  expect(view.evidence).toEqual([
    "warn",
    expect.stringMatching(/^not due · stale, last read 14\u00a0h ago$/),
  ]);
  expect(view.line).toContain("release lines stale");
  expect(view.header).toContain("1 stale");
});
