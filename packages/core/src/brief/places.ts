// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { AttentionTier } from "../attention.js";
import { type PlaceVisual, rolloutVisual, type VisualSource } from "./place-visuals.js";

type PlaceId = "line" | "environment" | "engineering" | "security";
interface PlaceRow {
  place: PlaceId;
  areas: AreaName[];
  unread?: { areas: AreaName[] };
  itemIds: string[];
  fresh: { itemIds: string[] };
  visual?: PlaceVisual;
}
interface PlaceReading {
  anchor: { kind: string };
  content: { itemIds?: readonly string[] | undefined } | null;
}
interface PlaceItem {
  id: string;
  ids: readonly string[];
  attention: AttentionTier;
}
interface AreaEnvelope {
  area: AreaName;
  envelope: { state: string; observedAt?: string | undefined };
}
import type { AreaName } from "../facts.js";

const AREAS: Readonly<Record<PlaceId, readonly AreaName[]>> = Object.freeze({
  line: ["github", "runs", "approvals", "lifecycle", "details", "upstream", "radar", "template"],
  environment: ["github", "lifecycle"],
  engineering: ["github", "runs", "template"],
  security: ["radar", "template", "security"],
});

export function placesOf(input: {
  readings: readonly PlaceReading[];
  items: readonly PlaceItem[];
  areas: readonly AreaEnvelope[];
  source: VisualSource;
}): PlaceRow[] {
  const rollout = rolloutVisual(input.source);
  return (["line", "environment", "engineering", "security"] as const).map((place) => {
    const kind = place === "line" ? "program" : place;
    const reading = input.readings.find(({ anchor }) => anchor.kind === kind)?.content;
    const members = new Set(reading?.itemIds ?? []);
    const items = input.items.filter((item) =>
      (members.has(item.id) || item.ids.some((id) => members.has(id))) &&
      !(place === "environment" && (item.id === "stack:lanes" || item.id.startsWith("lane-deploy:"))),
    );
    const itemIds = items.map((item) => item.id);
    const areas = [...AREAS[place]];
    const unread = areas.filter((area) => {
      const envelope = input.areas.find((entry) => entry.area === area)?.envelope;
      return !envelope || envelope.state === "unread" || envelope.state === "failed" || envelope.state === "incomplete";
    });
    return {
      place,
      areas,
      ...(unread.length ? { unread: { areas: unread } } : {}),
      itemIds,
      fresh: { itemIds: [] },
      ...(place === "engineering" && rollout ? { visual: rollout } : {}),
    };
  });
}
