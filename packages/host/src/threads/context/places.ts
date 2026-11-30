// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type AreaName,
  type Reading,
  SECURITY_RULE_SUBJECT,
  type ViewSnapshot,
} from "@spi-code/contracts";
import {
  campaignReading,
  paneReading,
  ruleReading,
  SECURITY_CAMPAIGN,
  SECURITY_CHIP_BYTE_BUDGET,
  SECURITY_TOOL,
  securityAt,
  securityState,
  unreadLists,
} from "./security.js";
import {
  areaEnvelopes,
  governedBy,
  NOT_READ,
  type ReadState,
  readState,
  readStateAt,
} from "./sweep.js";
import { upstreamReading, upstreamRowReading } from "./upstream.js";

type Content = NonNullable<Reading["content"]>;
export type ReadingList = string | readonly [group: string, index: number, list: string];

/** A chip held under its own budget: whole items leave these lists of its reading, last first. */
export interface PlaceFit {
  readonly budget: number;
  readonly lists: readonly ReadingList[];
  readonly tool: string;
}

export interface PlaceRead {
  readonly place: string;
  /** The chip's kind; a place unless it is one row of a place. */
  readonly kind?: string;
  /** A JSON pointer into the saved sweep that spi_evidence can take. */
  readonly at?: string;
  readonly nextSync?: string | undefined;
  readonly state: ReadState;
  readonly reading: Content | typeof NOT_READ | { readonly [key: string]: unknown };
  /** What the place itself says it did not read, beside its areas. */
  readonly notRead?: readonly string[];
  readonly fit?: PlaceFit;
}

/** Upstream's tiles and fold that the radar counts; with the radar not read they say so. */
function withoutRadar(content: Content): Content {
  return {
    ...content,
    tiles: content.tiles.map((tile) =>
      tile.label === "Toolchain" || tile.label === "Largest"
        ? { ...tile, value: NOT_READ, counts: NOT_READ }
        : tile,
    ) as Content["tiles"],
    folded: content.folded === null ? null : NOT_READ,
  };
}

interface Place {
  readonly place: string;
  readonly anchor?: Reading["anchor"]["kind"];
  readonly state: (view: ViewSnapshot) => ReadState;
  readonly at?: string;
  readonly masks?: Partial<Record<AreaName, (content: Content) => Content>>;
  /** A place drawn from its own part of the snapshot rather than a reading. */
  readonly own?: (
    view: ViewSnapshot,
  ) => (Omit<PlaceRead, "place" | "state"> & { readonly state?: ReadState }) | undefined;
}

const areas =
  (...names: AreaName[]) =>
  (view: ViewSnapshot) =>
    readState(areaEnvelopes(view, names));

/** The places a thread can read or attach, by the id the window gives each. */
export const PLACES: Readonly<Record<string, Place>> = {
  "place:upstream": {
    place: "Upstream",
    anchor: "upstream",
    state: areas("upstream", "radar"),
    masks: { radar: withoutRadar },
    own: upstreamReading,
  },
  "place:engineering-system": {
    place: "Template",
    anchor: "engineering",
    state: areas("template"),
  },
  "place:security": {
    place: "Security",
    at: "/security",
    state: securityState,
    own: ({ security }) => ({
      reading: paneReading(security),
      notRead: unreadLists(security),
      fit: { budget: SECURITY_CHIP_BYTE_BUDGET, lists: ["rules"], tool: SECURITY_TOOL },
    }),
  },
  "place:environment": {
    place: "Environment",
    anchor: "environment",
    at: "/briefing/environment",
    state: areas("lifecycle"),
  },
  "place:program": {
    place: "Today",
    anchor: "program",
    at: "/briefing/today",
    state: (view) => readStateAt(view, "/briefing/today") ?? readState([]),
  },
  "place:releases": {
    place: "Releases",
    anchor: "releases",
    at: "/releases",
    state: (view) => governedBy(readStateAt(view, "/releases/lines") ?? readState([]), "releases"),
  },
};

export const SERVICE_PLACE = "service:";

function contentOf(view: ViewSnapshot, match: (anchor: Reading["anchor"]) => boolean) {
  return view.readings.find(({ anchor }) => match(anchor))?.content ?? undefined;
}

/** A place's reading from the saved sweep, with what an unread area could not say masked as not read. */
export function readPlace(view: ViewSnapshot, id: string): PlaceRead | undefined {
  if (id.startsWith(SERVICE_PLACE)) {
    const service = id.slice(SERVICE_PLACE.length);
    const index = view.services?.findIndex((entry) => entry.service === service) ?? -1;
    if (index < 0) return undefined;
    const home = view.services?.[index]?.home ? `/services/${index}/home` : undefined;
    const content = contentOf(view, (anchor) => anchor.kind === "service" && anchor.id === service);
    return {
      place: `Service ${service}`,
      at: home ?? `/services/${index}`,
      state: (home && readStateAt(view, home)) || readState([]),
      reading: content ?? NOT_READ,
    };
  }
  const campaign = id.startsWith(SECURITY_CAMPAIGN) ? campaignReading(view, id) : undefined;
  if (campaign && !campaign.rule) {
    const evidence = securityAt(view);
    return {
      place: campaign.title,
      ...(evidence === undefined ? {} : { at: evidence }),
      state: securityState(view),
      reading: campaign.reading,
      notRead: unreadLists(view.security),
      fit: { budget: SECURITY_CHIP_BYTE_BUDGET, lists: ["rules"], tool: SECURITY_TOOL },
    };
  }
  if (campaign || id.startsWith(SECURITY_RULE_SUBJECT)) {
    const { title, at, reading } =
      campaign ?? ruleReading(view, id.slice(SECURITY_RULE_SUBJECT.length));
    const evidence = securityAt(view, at);
    return {
      place: title,
      kind: "security rule",
      ...(evidence === undefined ? {} : { at: evidence }),
      state: securityState(view),
      reading,
      notRead: unreadLists(view.security),
      fit: {
        budget: SECURITY_CHIP_BYTE_BUDGET,
        lists: ["facts", "where", "advisories"],
        tool: SECURITY_TOOL,
      },
    };
  }
  const place = Object.hasOwn(PLACES, id) ? PLACES[id] : undefined;
  if (!place) return upstreamRowReading(view, id);
  const own = place.own?.(view);
  const state = own?.state ?? place.state(view);
  const at = id === "place:security" ? securityAt(view) : place.at;
  if (own)
    return {
      place: place.place,
      ...(at === undefined ? {} : { at }),
      ...own,
      state,
    };
  const content = contentOf(view, (anchor) => anchor.kind === place.anchor);
  const masked = Object.entries(place.masks ?? {}).reduce(
    (at, [area, mask]) => (at && state.notRead.includes(area) ? mask(at) : at),
    content,
  );
  return {
    place: place.place,
    ...(place.at === undefined ? {} : { at: place.at }),
    state,
    reading: masked ?? NOT_READ,
  };
}
