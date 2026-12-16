// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  PROTOCOL_VERSION,
  parseMessage,
  type TodayMemberStation,
  TodayMemberStationSchema,
  type UpstreamStageId,
  UpstreamStageIdSchema,
} from "@spi-code/contracts";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from "react";
import { useStore } from "zustand";
import { watchStore } from "../store/watch.js";
import {
  FORMING_RELEASES_ANCHOR,
  type ReleasesSection,
  SHARED_COMPONENTS_ANCHOR,
} from "../views/releases/anchors.js";

/**
 * The places, in the order the sidebar lists them. Upstream is the only one left standing; the
 * others open their Today tab, and their routes stay so pins and saved links keep working.
 */
export const PLACES = [
  { kind: "upstream" },
  { kind: "environment" },
  { kind: "engineering-system" },
  { kind: "releases" },
  { kind: "security" },
] as const satisfies readonly Route[];

export type PlaceRoute =
  | { kind: "upstream"; stage?: UpstreamStageId }
  | EnvironmentRoute
  | { kind: "engineering-system" }
  | { kind: "releases"; section?: ReleasesSection }
  | { kind: "security" }
  | ServiceRoute
  | { kind: "release"; month: string };

/** The Environment place, on 7 days or one local day (`2026-11-12`) of it; the last 24 hours when absent. */
export type EnvironmentRoute = { kind: "environment"; range?: string };
const ENVIRONMENT_RANGE = /^(7-days|\d{4}-\d{2}-\d{2})$/;

/** A service page, on one of its tabs (Overview when absent) with one of that tab's rows open. */
export type ServiceRoute = { kind: "service"; id: string; tab?: string; row?: string };

/** Today's tabs after Overview (`yours` in a hash), which opens when the route names none. */
export const TODAY_TABS = ["forks", "template", "stack", "releases", "security"] as const;
export type TodayTab = (typeof TODAY_TABS)[number];

/** Each tab's name, Overview first. */
export const TODAY_TAB_LABELS: Readonly<Record<TodayTab | "yours", string>> = {
  yours: "Overview",
  forks: "Forks",
  template: "Template",
  stack: "Stack",
  releases: "Releases",
  security: "Security",
};

/** What Overview can be filtered to: a member's station, or a failing Main. */
/** The flow's PR doors that filter Overview to one row per PR. */
export const DOOR_FILTERS = ["release", "dependabot", "other"] as const;
export type DoorFilter = (typeof DOOR_FILTERS)[number];
export type TodayFilter = TodayMemberStation | "main" | DoorFilter;
export const isDoorFilter = (filter: TodayFilter | undefined): filter is DoorFilter =>
  (DOOR_FILTERS as readonly string[]).includes(filter ?? "");

/**
 * Today, on one of its tabs: Overview or Forks with an optional station filter, Stack on an
 * Environment range, Releases at a section or with one release month open.
 */
export type TodayRoute = {
  kind: "today";
  tab?: TodayTab;
  station?: TodayFilter;
  range?: string;
  section?: ReleasesSection;
  month?: string;
};

/** The Today tab that is home to one of the program's own repositories. */
export function programRepositoryTab(repository: string): TodayRoute | undefined {
  if (repository === "osdu-spi") return { kind: "today", tab: "template" };
  if (repository === "osdu-spi-stack") return { kind: "today", tab: "stack" };
  return undefined;
}

/** Only Overview and Forks show Today's items, so only they move its seen cursor. */
export const showsTodayItems = (route: Route): boolean =>
  route.kind === "today" && (route.tab === undefined || route.tab === "forks");

/** A thread in the centre, or the draft (`new`) that starts one. */
export type ThreadRoute = { kind: "thread"; id: string };
const THREAD_ID = /^[A-Za-z0-9-]+$/;

/** What Evidence was opened for: a Today item, or a Today line with each of its members. */
export type EvidenceSelection = { kind: "item" | "line" | "gap"; id: string };

/** What is open on a page: a Today row or a place's popover. */
export type OpenSelection = { kind: string; id: string };

/**
 * Evidence for a selection, or the whole sweep with none, and the way back: the page it was
 * opened from, what was open there (the selection when absent) with the Today subject it stands
 * for when it is not one itself.
 */
export type EvidenceRoute = {
  kind: "evidence";
  from?: TodayRoute | PlaceRoute | ThreadRoute;
  selection?: EvidenceSelection;
  open?: OpenSelection;
  about?: EvidenceSelection;
};

/** What the centre can hold. */
export type Route = TodayRoute | PlaceRoute | ThreadRoute | EvidenceRoute;

export type RouteKind = Route["kind"];
export type RouteOf<K extends RouteKind> = Extract<Route, { kind: K }>;

export const FORKS = { kind: "today", tab: "forks" } as const satisfies TodayRoute;
export type Destination = Route;

/**
 * The components the window can show. A route whose kind has no view is not listed in the
 * sidebar or Find, and its hash falls back like any unknown hash.
 */
export type Registry = {
  readonly views: { readonly [K in RouteKind]?: (route: RouteOf<K>) => ReactNode };
  /** Drawn at the end of the sidebar footer on every route. */
  readonly strip?: (() => ReactNode) | undefined;
  /** Where an unknown or unregistered hash lands; it must be registered. */
  readonly fallback: Route;
};

const SERVICE_ID = /^[a-z0-9][a-z0-9-]*$/;
const TAB = /^[a-z][a-z-]*$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const PLAIN = new Set<string>([
  "upstream",
  "environment",
  "engineering-system",
  "releases",
  "security",
]);
/** Hashes from before the places, still parsed so saved locations keep working. */
const ALIASES: Record<string, Route> = { template: { kind: "today", tab: "template" } };

/** The Today tab a place that moved into Today opens; any other route is itself. */
export function canonicalRoute(route: Route): Route {
  switch (route.kind) {
    case "environment":
      return { kind: "today", tab: "stack", ...(route.range ? { range: route.range } : {}) };
    case "engineering-system":
      return { kind: "today", tab: "template" };
    case "releases":
      return {
        kind: "today",
        tab: "releases",
        ...(route.section ? { section: route.section } : {}),
      };
    case "release":
      return { kind: "today", tab: "releases", month: route.month };
    case "security":
      return { kind: "today", tab: "security" };
    default:
      return route;
  }
}

function decode(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

const SELECTION = /^(item|line|gap)~(.+)$/;
const OPEN = /^([a-z][a-z-]*)~(.+)$/;
const sameSelection = (a: OpenSelection, b: OpenSelection) => a.kind === b.kind && a.id === b.id;

/** A Today row is its own Evidence subject; anything else stands for none unless it says so. */
const ownSubject = (open: OpenSelection | null | undefined): EvidenceSelection | null =>
  open && (open.kind === "item" || open.kind === "line") ? { kind: open.kind, id: open.id } : null;

function evidenceRoute(
  from: Route | undefined,
  selection: EvidenceSelection | null | undefined,
  open: OpenSelection | null | undefined,
  about: EvidenceSelection | null | undefined,
): EvidenceRoute {
  return {
    kind: "evidence",
    ...(from && from.kind !== "evidence" ? { from } : {}),
    ...(selection ? { selection } : {}),
    ...(open && !(selection && sameSelection(open, selection)) ? { open } : {}),
    ...(open && about && !ownSubject(open) ? { about } : {}),
  };
}

/** Old Evidence hashes that came from the Line return to Forks. */
function parseEvidence(query: string): EvidenceRoute {
  const params = new URLSearchParams(query);
  const selection = SELECTION.exec(params.get("sel") ?? "");
  const open = OPEN.exec(params.get("open") ?? "");
  const about = SELECTION.exec(params.get("about") ?? "");
  const fromLine = /^line(?:~.+)?$/.test(params.get("sheet") ?? "");
  return evidenceRoute(
    fromLine ? FORKS : parseRoute(params.get("from") ?? ""),
    selection?.[1] && selection[2]
      ? { kind: selection[1] as EvidenceSelection["kind"], id: selection[2] }
      : undefined,
    !fromLine && open?.[1] && open[2] ? { kind: open[1], id: open[2] } : undefined,
    about?.[1] && about[2]
      ? { kind: about[1] as EvidenceSelection["kind"], id: about[2] }
      : undefined,
  );
}

/** `service/<id>[/<tab>[/<row>]]`, each part encoded; a row needs its tab. */
function parseService(parts: readonly string[]): Route | undefined {
  if (parts.length > 3) return undefined;
  const [id, tab, row] = parts.map(decode);
  if (id === undefined || !SERVICE_ID.test(id)) return undefined;
  if (parts.length > 1 && (tab === undefined || !TAB.test(tab))) return undefined;
  if (parts.length > 2 && !row) return undefined;
  return { kind: "service", id, ...(tab ? { tab } : {}), ...(row ? { row } : {}) };
}

/** A Releases tab's part: a section anchor or a release month. */
function releasesPart(part: string): Pick<TodayRoute, "section" | "month"> | undefined {
  if (part === FORMING_RELEASES_ANCHOR || part === SHARED_COMPONENTS_ANCHOR)
    return { section: part };
  return MONTH.test(part) ? { month: part } : undefined;
}

/**
 * `today[/<tab>[/<part>]]`: a station filters Overview or highlights a Forks column, Stack takes an
 * Environment range, and Releases a section or a release month. The retired Activity tab's hash
 * opens Overview, which now holds its sections.
 */
function parseToday(parts: readonly string[]): Route | undefined {
  const [tab, part, ...rest] = parts;
  if (rest.length > 0) return undefined;
  if (tab === undefined) return { kind: "today" };
  if (tab === "yours" || tab === "activity" || tab === "forks") {
    if (part === undefined) return tab === "forks" ? { kind: "today", tab } : { kind: "today" };
    return tab !== "activity" &&
      (part === "main" ||
        (DOOR_FILTERS as readonly string[]).includes(part) ||
        TodayMemberStationSchema.safeParse(part).success)
      ? { kind: "today", ...(tab === "forks" ? { tab } : {}), station: part as TodayFilter }
      : undefined;
  }
  if (!(TODAY_TABS as readonly string[]).includes(tab)) return undefined;
  const route = { kind: "today", tab: tab as TodayTab } as const;
  if (part === undefined) return route;
  if (tab === "stack") return ENVIRONMENT_RANGE.test(part) ? { ...route, range: part } : undefined;
  const opens = tab === "releases" ? releasesPart(part) : undefined;
  return opens && { ...route, ...opens };
}

function todayHash(route: TodayRoute): string {
  const part =
    route.tab === "stack"
      ? route.range
      : route.tab === "releases"
        ? (route.month ?? route.section)
        : route.tab === undefined || route.tab === "forks"
          ? route.station
          : undefined;
  const tab = route.tab ?? (part ? "yours" : undefined);
  return `#${["today", ...(tab ? [tab] : []), ...(part ? [part] : [])].join("/")}`;
}

/** Reads a location hash (`#service/legal`, `release/2026-10`); undefined when it names no route. */
export function parseRoute(hash: string): Route | undefined {
  const path = hash.replace(/^#\/?/, "");
  if (path === "evidence" || path.startsWith("evidence?"))
    return parseEvidence(path.slice("evidence".length));
  const slash = path.indexOf("/");
  const head = slash < 0 ? path : path.slice(0, slash);
  if (head === "service")
    return slash < 0 ? undefined : parseService(path.slice(slash + 1).split("/"));
  if (head === "today") return parseToday(slash < 0 ? [] : path.slice(slash + 1).split("/"));
  const rest = slash < 0 ? undefined : decode(path.slice(slash + 1));
  if (Object.hasOwn(ALIASES, head)) return rest === undefined ? ALIASES[head] : undefined;
  if (
    head === "releases" &&
    (rest === FORMING_RELEASES_ANCHOR || rest === SHARED_COMPONENTS_ANCHOR)
  )
    return canonicalRoute({ kind: "releases", section: rest });
  if (head === "thread")
    return rest !== undefined && THREAD_ID.test(rest) ? { kind: "thread", id: rest } : undefined;
  if (head === "environment" && rest !== undefined)
    return ENVIRONMENT_RANGE.test(rest)
      ? canonicalRoute({ kind: "environment", range: rest })
      : undefined;
  if (head === "upstream" && rest !== undefined) {
    const stage = UpstreamStageIdSchema.safeParse(rest);
    return { kind: "upstream", ...(stage.success ? { stage: stage.data } : {}) };
  }
  if (PLAIN.has(head))
    return rest === undefined ? canonicalRoute({ kind: head } as Route) : undefined;
  switch (head) {
    case "release":
      return rest !== undefined && MONTH.test(rest)
        ? canonicalRoute({ kind: "release", month: rest })
        : undefined;
    default:
      return undefined;
  }
}

/** A route's hash; a place that moved into Today writes its tab's. */
export function routeHash(destination: Route): string {
  const route = canonicalRoute(destination);
  switch (route.kind) {
    case "service":
      return `#${["service", route.id, ...(route.tab ? [route.tab] : []), ...(route.tab && route.row ? [route.row] : [])].map(encodeURIComponent).join("/")}`;
    case "today":
      return todayHash(route);
    case "thread":
      return `#thread/${encodeURIComponent(route.id)}`;
    case "upstream":
      return route.stage ? `#upstream/${route.stage}` : "#upstream";
    case "evidence": {
      const params = new URLSearchParams();
      if (route.from) params.set("from", routeHash(route.from).slice(1));
      if (route.selection) params.set("sel", `${route.selection.kind}~${route.selection.id}`);
      if (route.open) params.set("open", `${route.open.kind}~${route.open.id}`);
      if (route.about) params.set("about", `${route.about.kind}~${route.about.id}`);
      const query = params.toString();
      return query ? `#evidence?${query}` : "#evidence";
    }
    default:
      return `#${route.kind}`;
  }
}

/** A passive link to one proven Evidence selection, or to the whole sweep when none is proven. */
export function evidenceLink(selection?: EvidenceSelection | null): string {
  return routeHash({ kind: "evidence", ...(selection ? { selection } : {}) });
}

/** The place a route names in the document title, sidebar and Find. */
export function routeLabel(route: Route): string {
  switch (route.kind) {
    case "today":
      return "Today";
    case "upstream":
      return "Upstream";
    case "environment":
      return "Environment";
    case "engineering-system":
      return "Template";
    case "releases":
      return "Releases";
    case "security":
      return "Security";
    case "service":
      return route.id;
    case "release":
      return `Release ${route.month}`;
    case "evidence":
      return "Evidence";
    case "thread":
      return route.id === "new" ? "New thread" : "Thread";
  }
}

export function sameRoute(a: Route, b: Route): boolean {
  return routeHash(a) === routeHash(b);
}

export function isReachable(route: Route, registry: Registry): boolean {
  return registry.views[canonicalRoute(route).kind] !== undefined;
}

/** The route a hash shows: unknown and unregistered hashes land on the registry's fallback. */
export function resolveRoute(hash: string, registry: Registry): Route {
  const route = parseRoute(hash);
  return route && isReachable(route, registry) ? route : registry.fallback;
}

export function renderRoute(destination: Route, registry: Registry): ReactNode {
  const route = canonicalRoute(destination);
  const view = registry.views[route.kind] as ((route: Route) => ReactNode) | undefined;
  return view?.(route);
}

// The browser fires hashchange after the task that set the hash; the window re-renders at once.
const listeners = new Set<() => void>();
function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  if (listeners.size === 0) {
    window.addEventListener("hashchange", emit);
    window.addEventListener("popstate", emit);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      window.removeEventListener("hashchange", emit);
      window.removeEventListener("popstate", emit);
    }
  };
}

function readHash() {
  return window.location.hash;
}

export function navigate(destination: Destination) {
  const hash = routeHash(destination);
  if (window.location.hash === hash) return;
  window.location.hash = hash;
  advanceHistory();
  emit();
}

/** Shows a route in place of the current history entry, with what is open on it, as a sent draft becomes its thread. */
export function replaceRoute(destination: Destination) {
  const hash = routeHash(destination);
  if (window.location.hash === hash) return;
  const open = openedAt(window.location.hash);
  window.history.replaceState(window.history.state, "", hash);
  if (open) opened = { ...open, hash };
  emit();
}

/**
 * Where the window is among the history entries this launch stamped, and the newest of them;
 * entries from before a reload belong to another document, so back and forward stay inside these.
 * `leaving` is the entry a back or forward has not yet left: until it lands, `at` is stale.
 */
let entries: { launch: string; at: number; top: number; leaving: number | null } | null = null;

const HISTORY_KEY = "spiHistory";

function stampOf(state: unknown): number | undefined {
  const stamp =
    state && typeof state === "object"
      ? (state as Record<string, { launch?: unknown; index?: unknown } | undefined>)[HISTORY_KEY]
      : undefined;
  return entries && stamp?.launch === entries.launch && typeof stamp.index === "number"
    ? stamp.index
    : undefined;
}

function stamp(index: number) {
  if (!entries) return;
  const state = window.history.state;
  window.history.replaceState(
    {
      ...(state && typeof state === "object" ? state : {}),
      [HISTORY_KEY]: { launch: entries.launch, index },
    },
    "",
  );
}

/** A new entry follows the one before and ends the history: what was ahead of it is gone. */
function advanceHistory() {
  if (!entries) return;
  entries.at += 1;
  entries.top = entries.at;
  entries.leaving = null;
  stamp(entries.at);
}

/** Reads where the window is: an entry it stamped keeps its index; any other is new. */
function followHistory() {
  const index = stampOf(window.history.state);
  if (index === undefined) advanceHistory();
  else if (entries) {
    entries.at = index;
    if (index !== entries.leaving) entries.leaving = null;
  }
}

function startHistory() {
  entries = { launch: crypto.randomUUID(), at: 0, top: 0, leaving: null };
  stamp(0);
}

if (typeof window !== "undefined") {
  window.addEventListener("hashchange", followHistory);
  window.addEventListener("popstate", followHistory);
}

/** Back through the window's own history; nothing at its first entry or while a step is landing. */
export function goBack() {
  if (!entries || entries.leaving !== null || entries.at <= 0) return;
  entries.leaving = entries.at;
  window.history.back();
}

/** Forward through the window's own history; nothing at its newest entry or while a step is landing. */
export function goForward() {
  if (!entries || entries.leaving !== null || entries.at >= entries.top) return;
  entries.leaving = entries.at;
  window.history.forward();
}

/** The Today route last shown this launch, so Today returns to its tab and station filter. */
let lastToday: TodayRoute | null = null;

/** Where the sidebar's Today row and Find's Today go: the Today tab and filter last shown. */
export function lastTodayRoute(): TodayRoute {
  return lastToday ?? { kind: "today" };
}

/** What is open, by the hash it is open under. */
let opened: {
  hash: string;
  selection: OpenSelection;
  subject: EvidenceSelection | null;
} | null = null;

function readOpened() {
  return opened;
}

/**
 * Called when a row or popover opens or closes, so the Swept capsule follows it: the
 * selection is what Back reopens, the subject what the capsule opens Evidence for (a Today row's
 * own when omitted; null opens the whole sweep).
 */
export function setOpenSelection(
  selection: OpenSelection | null,
  subject: EvidenceSelection | null = ownSubject(selection),
) {
  const next = selection ? { hash: window.location.hash, selection, subject } : null;
  if (
    opened?.hash === next?.hash &&
    opened?.selection === next?.selection &&
    sameSubject(opened?.subject, next?.subject)
  )
    return;
  opened = next;
  emit();
}

const sameSubject = (
  a: EvidenceSelection | null | undefined,
  b: EvidenceSelection | null | undefined,
) => a === b || (!!a && !!b && sameSelection(a, b));

const openedAt = (hash: string) => (opened?.hash === hash ? opened : null);

/** What is open on the page showing now; null when nothing is. */
export function openSelection(): OpenSelection | null {
  return openedAt(window.location.hash)?.selection ?? null;
}

/** What is open on the page showing now, for it to reopen after Evidence closes. */
export function useOpenSelection(): OpenSelection | null {
  useSyncExternalStore(subscribe, readOpened, readOpened);
  const hash = useSyncExternalStore(subscribe, readHash, readHash);
  return openedAt(hash)?.selection ?? null;
}

/**
 * Opens Evidence for a selection, or for what is open now when it stands for one, or the whole sweep.
 * Back returns to the page and what was open there. From Evidence
 * itself it keeps that way back.
 */
export function openEvidence(selection?: EvidenceSelection | null) {
  const current = parseRoute(window.location.hash);
  const here = openedAt(window.location.hash);
  const subject = selection === undefined ? (here?.subject ?? null) : selection;
  if (current?.kind === "evidence") {
    navigate(
      evidenceRoute(current.from, subject, current.open ?? current.selection, current.about),
    );
    return;
  }
  navigate(
    evidenceRoute(
      current,
      subject,
      here?.selection ?? (subject?.kind === "gap" ? null : subject),
      here?.subject,
    ),
  );
}

/** The whole sweep, keeping the way back to the page and what was open on it. */
export function showWholeSweep(route: EvidenceRoute) {
  navigate(evidenceRoute(route.from, null, route.open ?? route.selection, route.about));
}

/** A section, month or range Back from Evidence returned to with nothing open, to take focus once drawn. */
let returnTarget: string | null = null;

/** Back to the page Evidence came from, with what was open there. */
export function leaveEvidence(route: EvidenceRoute) {
  const from = canonicalRoute(route.from ?? { kind: "today" });
  const open = route.open ?? (route.selection?.kind === "gap" ? undefined : route.selection);
  returnTarget =
    !open && from.kind === "today" && (from.section || from.month || from.range)
      ? routeHash(from)
      : null;
  navigate(from);
  if (open) setOpenSelection(open, route.about);
}

/** Whether Back from Evidence just returned to the target showing now; answers true once. */
export function takeReturnFocus(): boolean {
  const target = returnTarget;
  returnTarget = null;
  return target !== null && target === window.location.hash;
}

const RegistryContext = createContext<Registry | undefined>(undefined);

export function RegistryProvider({
  registry,
  children,
}: {
  registry: Registry;
  children: ReactNode;
}) {
  return <RegistryContext.Provider value={registry}>{children}</RegistryContext.Provider>;
}

export function useRegistryOr(fallback: Registry): Registry {
  return useContext(RegistryContext) ?? fallback;
}

const LAST_PLACE_KEY = "spi-code.last-place";
/** The hash the window launched on, and whether the first snapshot has decided the landing. */
let launch: { hash: string; decided: boolean } | null = null;
/** The newest cursor this window acknowledged, so one cursor is sent once. */
let acknowledged = 0;
/** The newest cursor Today showed in the foreground, acknowledged when the operator looks away. */
let shown = 0;

/** A new launch: the next mount restores the last place and decides the landing again. */
export function relaunch() {
  launch = null;
  lastToday = null;
  acknowledged = 0;
  shown = 0;
}

/** A launch with no hash opens on the last place; a reload keeps its hash. */
function restoreLastPlace(registry: Registry) {
  if (launch) return;
  let hash = window.location.hash;
  if (hash === "") {
    let saved: string | null = null;
    try {
      saved = window.localStorage.getItem(LAST_PLACE_KEY);
    } catch {}
    const route = saved === null ? undefined : parseRoute(saved);
    if (route && isReachable(route, registry)) {
      hash = routeHash(route);
      window.history.replaceState(window.history.state, "", hash);
    }
  }
  launch = { hash, decided: false };
  startHistory();
}

/** The place a launch reopens: Stack drops its range and opens on the last 24 hours. */
function saveLastPlace(route: Route) {
  if (route.kind === "thread" && route.id === "new") return;
  try {
    const place = { ...canonicalRoute(route) };
    if (place.kind === "today") delete place.range;
    window.localStorage.setItem(LAST_PLACE_KEY, routeHash(place));
  } catch {}
}

function sendAcknowledge(cursor: number) {
  const parsed = parseMessage({
    version: PROTOCOL_VERSION,
    id: crypto.randomUUID(),
    kind: "request",
    type: "view.acknowledge",
    payload: { cursor },
  });
  if (!parsed.ok) throw new Error("Invalid view.acknowledge");
  window.spi?.postMessage(parsed.message);
}

function acknowledgeShown() {
  if (shown <= acknowledged) return;
  acknowledged = shown;
  sendAcknowledge(shown);
}

/** The ping id that tells desktop main the acknowledgement is through; its leave.ts holds the same. */
const LEAVE_ID = "window-leave";

/** The app is going away: acknowledge what Today showed, then ping so the host's pong confirms it. */
function leave() {
  acknowledgeShown();
  const parsed = parseMessage({
    version: PROTOCOL_VERSION,
    id: LEAVE_ID,
    kind: "request",
    type: "ping",
    payload: {},
  });
  if (!parsed.ok) throw new Error("Invalid leave ping");
  window.spi?.postMessage(parsed.message);
}

/**
 * Opens on Today when an Interrupt item arrived since the last acknowledgement, otherwise
 * on the last place. The baseline holds while Today stays in the foreground: the newest
 * snapshot it showed is acknowledged when the operator leaves Today, the window goes to the
 * background or reloads, or the app quits.
 */
function useLanding(route: Route, registry: Registry) {
  const snapshot = useStore(watchStore, (state) => state.snapshot);
  // The Watch gate holds Today's items while Watch is not ready, so nothing was seen.
  const watchShown = useStore(watchStore, (state) => !state.setup || state.setup.watchReady);

  useEffect(() => {
    saveLastPlace(route);
    if (route.kind === "today") lastToday = route;
  }, [route]);

  useEffect(() => {
    if (!snapshot || !launch || launch.decided) return;
    launch.decided = true;
    // A place the operator chose since launch is not overridden.
    if (window.location.hash !== launch.hash || !registry.views.today) return;
    // The host lists in `seen.since` the Interrupt items that arrived since the last acknowledgement.
    if (snapshot.body.seen.since.length > 0) navigate({ kind: "today" });
  }, [snapshot, registry]);

  useEffect(() => {
    if (!snapshot || !watchShown || !showsTodayItems(route)) return;
    const { cursor } = snapshot;
    const mark = () => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      if (cursor <= (snapshot.body.seen.cursor ?? 0)) return;
      shown = Math.max(shown, cursor);
    };
    mark();
    window.addEventListener("focus", mark);
    document.addEventListener("visibilitychange", mark);
    return () => {
      window.removeEventListener("focus", mark);
      document.removeEventListener("visibilitychange", mark);
    };
  }, [snapshot, watchShown, route]);

  useEffect(() => window.spi?.onLeave?.(leave), []);

  const onToday = showsTodayItems(route);
  useEffect(() => {
    if (!onToday) return;
    const hidden = () => {
      if (document.visibilityState !== "visible") acknowledgeShown();
    };
    window.addEventListener("blur", acknowledgeShown);
    window.addEventListener("pagehide", acknowledgeShown);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("blur", acknowledgeShown);
      window.removeEventListener("pagehide", acknowledgeShown);
      document.removeEventListener("visibilitychange", hidden);
      acknowledgeShown();
    };
  }, [onToday]);
}

/** The current route, kept in the location hash so a reload returns to the same place. */
export function useNavigation(registry: Registry) {
  restoreLastPlace(registry);
  const hash = useSyncExternalStore(subscribe, readHash, readHash);
  const route = useMemo(() => resolveRoute(hash, registry), [hash, registry]);
  useLanding(route, registry);
  return { route, navigate };
}
