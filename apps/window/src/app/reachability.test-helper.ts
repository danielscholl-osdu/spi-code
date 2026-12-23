// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import { ICONS } from "../components/icons/Icon.js";
import { restatesHeadline } from "../components/opened-body/content.js";
import { plainTitle } from "../text.js";
import { clockTime, instantsIn, timedText, whenText } from "../time.js";
import { activityView, IDLE_LABEL_SHARE } from "../views/environment/activity.js";
import { borrowDetail, borrowInRange } from "../views/environment/borrows.js";
import { environmentOpening, runName } from "../views/environment/opening.js";
import { daysOf, rangeOf, WEEK, within } from "../views/environment/range.js";
import { eventSpan, eventText, eventWhen, stateWord } from "../views/environment/timeline.js";
import { releaseSectionCases } from "../views/releases/reachability.test-helper.js";
import {
  TEMPLATE_TAB_EXEMPTIONS,
  templateTabCases,
} from "../views/template/reachability.test-helper.js";
import { causeNotRead, causeRow } from "../views/today/CanWait.js";
import { blockedForks, sortForks } from "../views/today/Forks.js";
import { ageInOneUnit } from "../views/today/parts.js";
import {
  lensFields,
  RETIRED_SERVICE_READING,
  RETIRED_SERVICE_REPOSITORY,
  RETIRED_TEMPLATE_DETAILS,
} from "./lens-fields.test-helper.js";
import type { Destination, Registry } from "./navigation.js";
import { placeFreshCases } from "./place-reachability.test-helper.js";

export type Selector = string | ((root: ParentNode) => Element | null | undefined);

/** A signed-off place a field's home starts from: Today, the strip, Forks, a place. */
export type Start = { name: string; surface: string; route: Destination };

/** Where a field lives: its start, then at most one click on a visible target. */
export type Home = {
  name: string;
  start: Start;
  step?: Selector;
  /** The wall clock pinned before the home renders, for a home that draws times against it. */
  clock?: number;
};

/** What a click on the drawn field opens: a place, or the row's body in place. */
export type Opens = { click: Selector } & ({ place: Destination } | { opened: string });

export type Reach = {
  pointer: string;
  value: string;
  home: Home;
  selector: Selector;
  attribute?: string;
  contains?: boolean;
  blank?: boolean;
  /** The field's value as this surface shows it, when it shares its element with other text. */
  read?: (element: Element) => string;
  /** Folds a surface's own wording of the field before two surfaces are compared. */
  canon?: (value: string) => string;
  exempt?: string;
  /** The surface draws only `value`, a prefix of the leaf; `tail` renders nowhere, named by `reason`. */
  partial?: { tail: string; reason: string };
  opens?: Opens;
  /** Words the window works out from several leaves: drawn, but covering no leaf. */
  derived?: true;
};

/** Exact index-free leaf patterns, so a new leaf elsewhere never inherits the exemption. */
export type Exemption = {
  patterns: readonly string[];
  reason: string;
  when?: (value: unknown, leaf: { pointer: string; snapshot: Leaves }) => boolean;
  /** A contract field core doesn't fill yet: no fixture leaf has to use it, so it's never stale. */
  pending?: true;
};

type Leaves = Pick<ViewSnapshot, "briefing" | "releases" | "services">;
type Lane = ViewSnapshot["briefing"]["environment"]["lanes"][number];
type Event = Lane["events"][number];
type Repo = ViewSnapshot["briefing"]["repositories"]["rows"][number];
/** The Activity row as each range draws it: 24 h, 7 days, and each of its days. */
const activitiesOf = (env: Leaves["briefing"]["environment"]) =>
  [rangeOf(env), rangeOf(env, WEEK), ...daysOf(env).map(({ key }) => rangeOf(env, key))].map(
    (range) => activityView(env, range.from, range.to),
  );

const at = (pointer: string) => `[data-pointer="${pointer}"]`;
const quote = (value: string) => JSON.stringify(value);
const nextSync = (value: string) => value.replace(/^Next sync /, "");
const subText = (value: string) => timedText(plainTitle(value), { hint: false });
const NOTES_STATE: Readonly<Record<string, string>> = {
  Approved: "approved",
  Draft: "draft",
  "No notes yet": "none",
  "Notes file invalid": "invalid",
};
const ownText = (element: Element) =>
  [...element.childNodes]
    .filter((node) => node.nodeType === 3)
    .map((node) => node.textContent ?? "")
    .join("")
    .trim();

const start = (name: string, route: Destination, surface: string = route.kind): Start => ({
  name,
  surface,
  route,
});

export const STARTS = {
  today: start("Today", { kind: "today" }),
  evidence: start("Evidence", { kind: "evidence" }),
  strip: start("Footer sweep", { kind: "today" }, "strip"),
  forks: start("Today", { kind: "today", tab: "forks" }),
  upstream: start("Upstream", { kind: "upstream" }),
  environment: start("Environment", { kind: "environment" }),
  environmentWeek: start("Environment, 7 days", { kind: "environment", range: WEEK }),
  environmentDay: (day: string) =>
    start(`Environment, ${day}`, { kind: "environment", range: day }, "environment"),
  engineering: start("Template", { kind: "engineering-system" }),
  releases: start("Releases", { kind: "releases" }),
  security: start("Security", { kind: "security" }),
  service: (id: string) => start(`Service ${id}`, { kind: "service", id }),
  release: (month: string) => start(`Release ${month}`, { kind: "release", month }),
} as const;

const PLACE_STARTS: Record<string, (id?: string) => Start> = {
  environment: () => STARTS.environment,
  engineering: () => STARTS.engineering,
  releases: () => STARTS.releases,
  security: () => STARTS.security,
};
const SELECTABLE_PLACES = new Set(["environment", "engineering"]);
/** A place's own heading, which differs from its start's name only for a service. */
const placeLabel = (from: Start) => (from.route.kind === "service" ? from.route.id : from.name);
/** A place by name: its own section, or its body inside the Today tab that carries it. */
const placeBody = (name: string) =>
  `:is(section.place[aria-label=${quote(name)}], .place-in-tab[data-place-name=${quote(name)}])`;

function home(name: string, from: Start, step?: Selector): Home {
  return { name, start: from, ...(step ? { step } : {}) };
}

const MOVE_CARD =
  "spicode-btoz: Next move holds the rollout item (T22): it draws core's todo rows, its chip draws the next sync and the Timeline draws what each node reaches, and the card opens no popover";

const TODAY = home("Today", STARTS.today);
const EVIDENCE = home("Evidence", STARTS.evidence);
const FORKS = home("Today, Forks", STARTS.forks);
const TEMPLATE_MENU = home(
  "Template · Repository menu",
  STARTS.engineering,
  '[data-view-pane="engineering-system"] .repo-menu-trigger',
);

/** The lens-field homes t1k.189 ruled, opened the way lens-retirement.test.tsx opens them. */
function lensHome(name: string): Home {
  const [place = "", target] = name.split(" · ");
  const from = place.startsWith("Service ")
    ? STARTS.service(place.slice(8))
    : place === "Environment"
      ? STARTS.environment
      : place === "Template"
        ? STARTS.engineering
        : place === "Today"
          ? STARTS.today
          : STARTS.upstream;
  const step =
    target === "Stack repository"
      ? ".env-repository-name"
      : target === "Repository"
        ? '[data-section="repository"] > summary'
        : target === "Upstream sync Detail"
          ? "[data-service-detail='upstream']"
          : undefined;
  return home(name, from, step);
}

function overlaps(hold: Event, e: Event) {
  const end = (x: Event) => (x.end === undefined ? Number.POSITIVE_INFINITY : Date.parse(x.end));
  return Date.parse(e.start) <= end(hold) && end(e) >= Date.parse(hold.start);
}

/** Every Briefing and Releases field the window draws, each at its home surface. */
export function reachCases(snapshot: ViewSnapshot): Reach[] {
  const { briefing, releases } = snapshot;
  const cases: Reach[] = placeFreshCases(snapshot);
  const add = (
    pointer: string,
    value: unknown,
    where: Home,
    selector: Selector,
    extra: Partial<Reach> = {},
  ) => {
    cases.push({ pointer, value: String(value), home: where, selector, ...extra });
  };
  for (const row of lensFields(snapshot)) {
    const { lens: _, home: name, ...field } = row;
    cases.push({ ...field, home: lensHome(name) });
  }

  const { template } = briefing.repositories;
  const engineering = home("Template", STARTS.engineering);
  const engineeringDetails = lensHome("Template · Details");
  const templateFact = at("/briefing/repositories/template");
  if (template)
    for (const [key, selector] of [
      ["label", ".inbox-fact-label"],
      ["figure", ".inbox-fact-figure"],
      ["sub", ".inbox-fact-sub"],
    ] as const)
      add(
        `/briefing/repositories/template/${key}`,
        template[key],
        engineeringDetails,
        `${templateFact} ${selector}`,
        { exempt: RETIRED_TEMPLATE_DETAILS },
      );
  add(
    "/briefing/sweptAt",
    briefing.sweptAt,
    home("Footer sweep, open", STARTS.strip, "[data-slot=sidebar-footer] [data-sweep-line]"),
    () => document.querySelector("[data-sweep-popover] .capsule-pop-title time"),
    {
      attribute: "dateTime",
    },
  );

  add(
    "/briefing/sweptAt",
    briefing.sweptAt,
    home("Upstream", STARTS.upstream),
    ".centre-title time.today-date",
    { attribute: "dateTime" },
  );

  cases.push(...tableCases(snapshot), ...lowerCases(snapshot));
  cases.push(...templateTabCases(snapshot, engineering));

  const readings = snapshot.readings.flatMap(({ anchor, content }) => {
    const place = PLACE_STARTS[anchor.kind];
    if (!content || !place) return [];
    const from = place("id" in anchor ? anchor.id : undefined);
    return [
      {
        kind: anchor.kind,
        name: placeLabel(from),
        from,
        ids: new Set(content.items.map(({ id }) => id)),
        groups: new Map(content.items.map(({ id, group }) => [id, group])),
      },
    ];
  });
  const items = [
    ...briefing.focus.map((item, index) => [`/briefing/focus/${index}`, item] as const),
    ...briefing.rest.map((item, index) => [`/briefing/rest/${index}`, item] as const),
  ];
  for (const [pointer, item] of items) {
    const title = plainTitle(item.title);
    const id = quote(item.id);
    const moveCard = item.id === "rollout";
    for (const reading of readings.filter(
      ({ ids, kind }) => ids.has(item.id) && !(moveCard && kind === "engineering"),
    )) {
      const where = home(reading.from.name, reading.from);
      if (reading.kind === "engineering") {
        const row = `.template-own .yours-row[data-item-id=${id}]`;
        add(`${pointer}/title`, title, where, `${row} .yours-what [data-pointer]`);
        add(`${pointer}/rung`, `P${item.rung}`, where, "", {
          exempt:
            "spicode-0dp0.5: Template's own table draws the row's To do section, not its rung",
        });
        add(`${pointer}/scope`, item.scope, where, ".template-own > h2");
        if (item.sub)
          add(`${pointer}/sub`, subText(item.sub), where, "", {
            exempt:
              "spicode-0dp0.5: Template's own table draws its line's detail and age in separate columns",
          });
        continue;
      }
      const li = `${placeBody(reading.name)} li.place-item[data-item-id=${id}]`;
      add(`${pointer}/title`, title, where, `${li} .place-item-title`, { canon: nextSync });
      add(`${pointer}/rung`, `P${item.rung}`, where, `${li} .place-rank`);
      add(`${pointer}/scope`, item.scope, where, `${li} .place-scope`);
      if (item.sub) add(`${pointer}/sub`, subText(item.sub), where, `${li} .place-item-sub`);
      if (item.next) add(`${pointer}/next`, plainTitle(item.next), where, `${li} .place-item-next`);
      const group = reading.groups.get(item.id) ?? "";
      if (item.due && instantsIn(group).includes(Date.parse(item.due.at))) {
        const heading = (root: ParentNode) =>
          root.querySelector(li)?.closest(".place-group")?.querySelector(":scope > h3 time");
        add(`${pointer}/due/at`, item.due.at, where, heading, { attribute: "dateTime" });
        add(
          `${pointer}/due/before`,
          subText(`Before ${item.due.before}`),
          where,
          `${li} .place-item-content`,
          { attribute: "title" },
        );
      } else if (item.due) {
        const time = `${li} .place-item-meta time`;
        add(`${pointer}/due/at`, item.due.at, where, time, { attribute: "dateTime" });
        add(`${pointer}/due/before`, `Before ${item.due.before}`, where, time);
      }
      if (item.owned) add(`${pointer}/owned`, "Owned", where, `${li} .place-owned`);
    }
    if (moveCard) {
      const held = { exempt: MOVE_CARD };
      for (const key of [
        "rung",
        "scope",
        "title",
        "cls",
        "sub",
        "next",
        "cause",
        "effect",
      ] as const)
        if (item[key] !== undefined) add(`${pointer}/${key}`, item[key], engineering, "", held);
      item.more?.forEach((entry, index) => {
        add(`${pointer}/more/${index}/label`, entry.label, engineering, "", held);
        add(`${pointer}/more/${index}/text`, subText(entry.text), engineering, "", held);
      });
      continue;
    }

    const reading = readings.find(
      ({ kind, ids }) => SELECTABLE_PLACES.has(kind) && ids.has(item.id),
    );
    const opener = reading && {
      from: reading.from,
      step:
        reading.kind === "engineering"
          ? `.template-own .yours-row[data-item-id=${id}] .row-card-trigger`
          : `${placeBody(reading.name)} [data-selection-id=${id}]`,
    };
    if (!opener) continue;
    const opened = home(`${opener.from.name} · Popover ${item.id}`, opener.from, opener.step);
    add(`${pointer}/cls`, item.cls, opened, "", {
      exempt: "Z3: the popover tells the reading, not core's class",
    });
    const member = (briefing.lines ?? []).some(({ members }) =>
      members.some((m) => m.id === item.id || m.ids.includes(item.id)),
    );
    const heading = timedText(plainTitle(item.title), { hint: false });
    for (const [key, selector] of [
      ["cause", ".popover .opened-body > p:not([class])"],
      ["effect", ".popover .opened-body-effect"],
      ["next", ".popover .opened-body-step"],
    ] as const) {
      const value = timedText(plainTitle(item[key]), { hint: false });
      if (!value) continue;
      const exempt = member
        ? "Z3: a Today member's popover tells the member's reading, not the item's"
        : key === "cause" && restatesHeadline(value, heading)
          ? "Z3: the popover drops a cause that restates its title"
          : key === "effect" && /^Nothing (?:else )?waits(?: on it)?[.!]?$/i.test(value)
            ? "Z3: the popover drops an effect that says nothing waits"
            : undefined;
      add(`${pointer}/${key}`, value, opened, selector, exempt ? { exempt } : {});
    }
  }

  const environment = briefing.environment;
  const environmentHome = home("Environment", STARTS.environment);
  const now = new Date(Date.parse(environment.to));
  const to = now.getTime();
  const base = "/briefing/environment";
  const status = environment.status;
  const addParts = (
    pointer: string,
    parts: NonNullable<typeof environment.lineParts>,
    where: Home,
    selector: Selector,
  ) => {
    parts.forEach((part, index) => {
      if (typeof part === "string") {
        add(`${pointer}/${index}`, whenText(plainTitle(part), to), where, selector, {
          contains: true,
        });
      } else {
        const result = `${selector} .env-result-word`;
        add(`${pointer}/${index}/text`, part.text, where, result);
        add(`${pointer}/${index}/tone`, part.tone, where, result, { attribute: "data-tone" });
      }
    });
  };
  if (status) {
    const chip = ".place-tab-actions .env-state";
    add(`${base}/status/state`, status.state, environmentHome, chip, {
      attribute: "data-state",
    });
    add(`${base}/status/label`, status.label, environmentHome, `${chip} .env-state-label`);
    if (status.length)
      add(`${base}/status/length`, status.length, environmentHome, `${chip} .env-state-length`);
    if (status.reason)
      add(
        `${base}/status/reason`,
        whenText(plainTitle(status.reason), to),
        environmentHome,
        `${chip} .env-state-why`,
        { contains: true },
      );
    if (status.reasonParts)
      addParts(
        `${base}/status/reasonParts`,
        status.reasonParts,
        environmentHome,
        `${chip} .env-state-why`,
      );
    status.live?.forEach(({ id, fork }, index) => {
      add(
        `${base}/status/live/${index}/fork`,
        fork,
        environmentHome,
        `${chip} [data-opens=${quote(`borrow~${id}`)}]`,
      );
    });
  }
  if (environment.up) {
    const up = ".place-tab-actions .env-up";
    add(`${base}/up/text`, environment.up.text, environmentHome, up);
    if (environment.up.title)
      add(`${base}/up/title`, whenText(environment.up.title, to), environmentHome, up, {
        attribute: "title",
      });
    if (environment.up.notRead)
      add(`${base}/up/notRead`, "true", environmentHome, up, { attribute: "data-not-read" });
  }
  if (environment.lastReset) {
    const reset = ".place-tab-actions .env-last-reset";
    add(`${base}/lastReset/text`, environment.lastReset.text, environmentHome, reset);
    if (environment.lastReset.title)
      add(
        `${base}/lastReset/title`,
        whenText(environment.lastReset.title, to),
        environmentHome,
        reset,
        { attribute: "title" },
      );
    if (environment.lastReset.tone)
      add(`${base}/lastReset/tone`, environment.lastReset.tone, environmentHome, reset, {
        attribute: "data-tone",
      });
  }
  if (environment.version)
    add(`${base}/version`, environment.version, environmentHome, ".env-version");
  if (environment.forksNote)
    add(`${base}/forksNote`, environment.forksNote, environmentHome, ".env-forks-note");
  const words = environment.words;
  if (words) {
    if (briefing.repositories.rows.some(({ name }) => name === "osdu-spi-stack"))
      add(`${base}/words/repository`, words.repository, environmentHome, ".env-repository-name", {
        attribute: "title",
      });
    if (environment.lanes.length || environment.activity) {
      add(`${base}/words/range`, words.range, environmentHome, ".env-range", {
        attribute: "aria-label",
      });
      add(`${base}/words/day`, words.day, environmentHome, ".env-day h3");
      add(
        `${base}/words/daySwitch`,
        words.daySwitch,
        environmentHome,
        ".env-range button:first-child",
      );
      add(
        `${base}/words/weekSwitch`,
        words.weekSwitch,
        environmentHome,
        ".env-range button:last-child",
      );
    }
  }
  // Each field at the first range that draws it: 24 h, then 7 days, then the day that holds it.
  const days = daysOf(environment);
  const ranges = [
    { range: rangeOf(environment), from: STARTS.environment },
    ...(environment.activity
      ? [
          { range: rangeOf(environment, WEEK), from: STARTS.environmentWeek },
          ...days.map(({ key }) => ({
            range: rangeOf(environment, key),
            from: STARTS.environmentDay(key),
          })),
        ]
      : []),
  ];
  const drawn = new Set<string>();
  const first = (key: string) => !drawn.has(key) && !!drawn.add(key);
  const popover = ".popover .opened-body";
  if (environment.activity) {
    const week = home("Environment, 7 days", STARTS.environmentWeek);
    if (words) {
      add(`${base}/words/week`, words.week, week, ".env-day h3");
      const weekFrom = Date.parse(environment.from);
      const weekBorrows =
        environment.borrows?.filter((borrow) => borrowInRange(borrow, weekFrom, to)) ?? [];
      if (weekBorrows.length > 0 || environment.forksNote) {
        const row = ".env-borrow-days";
        if (words.borrowsRow)
          add(`${base}/words/borrowsRow`, words.borrowsRow, week, `${row} .env-lane-label`);
        if (weekBorrows.length > 0) {
          const pill = `${row} .env-pill`;
          add(`${base}/words/forksCount`, words.forksCount, week, pill, {
            attribute: "title",
            contains: true,
          });
          const activityWords = environment.activity.words;
          const perDay = days.map(
            ({ start, end }) =>
              weekBorrows.filter((borrow) => {
                const at = Date.parse(borrow.start);
                return at >= start && at < end;
              }).length,
          );
          for (const [word, n] of [
            ["borrows", perDay.find((count) => count > 1)],
            ["borrow", perDay.find((count) => count === 1)],
          ] as const) {
            if (n === undefined) continue;
            const one = (root: ParentNode) =>
              [...root.querySelectorAll(pill)].find(
                (element) => element.firstChild?.textContent === String(n),
              );
            add(`${base}/activity/words/${word}`, activityWords[word], week, one, {
              attribute: "aria-label",
              contains: true,
            });
          }
          const failed = (root: ParentNode) =>
            [...root.querySelectorAll(pill)].find((element) => element.querySelector("small"));
          if (weekBorrows.some(({ result }) => result === "failed"))
            add(`${base}/words/states/failed`, words.states.failed, week, failed, {
              attribute: "title",
              contains: true,
            });
        }
      }
      if (days.length > 0) {
        const day = home("Environment, a day", STARTS.environmentDay(days[0]?.key ?? ""));
        add(`${base}/words/weekSwitch`, words.weekSwitch, day, ".env-back", { contains: true });
      }
    }
    const heading = (day: string) => `.env-day-heading[data-day=${quote(day)}]`;
    if (days[0])
      add(`${base}/from`, environment.from, week, heading(days[0].key), {
        attribute: "data-from",
      });
    environment.days?.forEach(({ day, from }, index) => {
      add(`${base}/days/${index}/day`, day, week, heading(day), { attribute: "data-day" });
      add(`${base}/days/${index}/from`, from, week, heading(day), { attribute: "data-from" });
    });
  }
  for (const { range, from: rangeStart } of ranges) {
    const place = home(rangeStart.name, rangeStart);
    const opened = (what: string, step: string) => ({
      ...home(`${rangeStart.name} · ${what}`, rangeStart, step),
      clock: to,
    });
    const activity = activityView(environment, range.from, range.to);
    if (activity && environment.activity) {
      const pointer = `${base}/activity`;
      if (first("activity-label"))
        add(`${pointer}/label`, activity.label, place, ".env-activity .env-lane-label");
      const idle = activity.segments.some(
        ({ segment, start, end }) =>
          segment.kind === "idle" && end - start > (range.to - range.from) * IDLE_LABEL_SHARE,
      );
      if (idle && first("activity-idle"))
        add(`${pointer}/words/idle`, activity.words.idle, place, ".env-activity .env-idle-label", {
          contains: true,
        });
      activity.legend.forEach(([mark, label]) => {
        if (!first(`legend:${mark}`)) return;
        const state =
          mark === "ok" || mark === "failed" || mark === "running" || mark === "cancelled";
        if (state)
          add(`${base}/words/states/${mark}`, label, place, `[data-legend=${quote(mark)}]`);
        else if (mark in activity.words)
          add(`${pointer}/words/${mark}`, label, place, `[data-legend=${quote(mark)}]`);
      });
      environment.activity.segments.forEach((segment, index) => {
        if (!segment.title || !activity.segments.some((visible) => visible.segment === segment))
          return;
        if (!first(`activity:${segment.start}`)) return;
        const part = `${pointer}/segments/${index}`;
        const bar = `[data-opens=${quote(`activity~${segment.start}`)}]`;
        const where = opened(`activity ${segment.start}`, bar);
        if (segment.kind === "borrowed")
          add(`${part}/kind`, segment.kind, place, bar, { attribute: "data-mark" });
        add(`${part}/title`, segment.title, where, `${popover} h3`);
        add(`${part}/start`, eventWhen(segment, now, words), where, `${popover} > p`);
        add(`${part}/end`, eventWhen(segment, now, words), where, `${popover} > p`);
        if (segment.kind === "estimated")
          add(
            `${pointer}/words/estimatedNote`,
            activity.words.estimatedNote,
            where,
            `${popover} .opened-body-effect`,
          );
      });
    }
    if (
      words &&
      !range.week &&
      environment.borrows?.some((borrow) => borrowInRange(borrow, range.from, range.to)) &&
      first("words:forks")
    )
      add(`${base}/words/forks`, words.forks, place, ".env-borrows h4");
    environment.borrows?.forEach((borrow, index) => {
      if (range.week || !borrowInRange(borrow, range.from, range.to)) return;
      if (!first(`borrow:${borrow.id}`)) return;
      const pointer = `${base}/borrows/${index}`;
      const bar = `[data-borrow=${quote(borrow.id)}]`;
      const where = opened(`borrow ${borrow.id}`, bar);
      const words = { contains: true };
      add(`${pointer}/fork`, borrow.fork, where, `${popover} h3`);
      if (borrow.branch) add(`${pointer}/branch`, borrow.branch, where, `${popover} > p`, words);
      add(`${pointer}/result`, borrow.result, place, bar, { attribute: "data-result" });
      const detail = borrowDetail(borrow, to);
      add(`${pointer}/start`, detail, where, `${popover} > p`, words);
      if (borrow.end) add(`${pointer}/end`, detail, where, `${popover} > p`, words);
      if (borrow.detail)
        add(
          `${pointer}/detail`,
          timedText(borrow.detail, { now: to }),
          where,
          `${popover} > p`,
          words,
        );
      if (borrow.homeLabel)
        add(`${pointer}/homeLabel`, borrow.homeLabel, where, ".popover .popover-rows a");
      if (borrow.overlap)
        add(`${pointer}/overlap`, borrow.overlap, where, `${popover} .opened-body-effect`);
      borrow.links.forEach(({ label, kind, url }, link) => {
        const pill = `${popover} a[href=${quote(url)}]`;
        add(`${pointer}/links/${link}/label`, label, where, pill, words);
        if (kind)
          add(`${pointer}/links/${link}/kind`, kind, where, pill, { attribute: "data-kind" });
        add(`${pointer}/links/${link}/url`, url, where, pill, { attribute: "href" });
      });
    });
    environment.lanes.forEach((lane, laneIndex) => {
      const pointer = `/briefing/environment/lanes/${laneIndex}`;
      const row = `.env-row[data-lane=${quote(lane.id)}]`;
      const activityHold = activity && lane.id === "holds" ? activity : undefined;
      if (!activityHold && first(`lane:${lane.id}`)) {
        add(`${pointer}/label`, lane.label, place, `${row} .env-lane-label`, { contains: true });
        if (lane.cadence) add(`${pointer}/cadence`, lane.cadence, place, `${row} .env-cadence`);
      }
      if (lane.next && !range.day && first(`next:${pointer}`)) {
        const next = `${row} .env-next`;
        add(`${pointer}/next/text`, lane.next.text, place, next, { contains: true });
        add(`${pointer}/next/version`, lane.next.version, place, next, { contains: true });
        add(`${pointer}/next/pr/number`, String(lane.next.pr.number), place, next, {
          contains: true,
        });
        add(`${pointer}/next/pr/url`, lane.next.pr.url, place, `${next} a`, { attribute: "href" });
      }
      if (!lane.next && lane.pending && !range.day && first(`pending:${pointer}`))
        add(`${pointer}/pending`, lane.pending, place, `${row} .env-pending`);
      lane.missed?.forEach((slot, index) => {
        if (!within(range, slot, slot, to) || !first(`missed:${pointer}:${slot}`)) return;
        add(`${pointer}/missed/${index}`, slot, place, `${row} [data-missed=${quote(slot)}]`, {
          attribute: "data-missed",
        });
      });
      lane.events.forEach((e, index) => {
        if (!within(range, e.start, e.end, to)) return;
        if (activityHold && !activityHold.holds.includes(e)) return;
        if (!first(`event:${lane.id}:${e.id}`)) return;
        const event = `${pointer}/events/${index}`;
        const bar = `button[data-event=${quote(`${lane.id}:${e.id}`)}]`;
        if (e.byHand) add(`${event}/byHand`, "true", place, bar, { attribute: "data-by-hand" });
        if (range.week)
          add(`${event}/label`, e.label, place, bar, { attribute: "aria-label", contains: true });
        else
          add(
            `${event}/label`,
            eventText(e),
            place,
            `${bar} ${activityHold ? ".env-hold-label" : ".env-event-label"}`,
            { contains: !!activityHold },
          );
        const state = activityHold ? "held" : stateWord(words, e.state);
        if (state)
          add(`${event}/state`, state, place, bar, {
            ...(activityHold
              ? {
                  read: (element: Element) =>
                    element.getAttribute("data-mark") === "maintenance" ? "held" : "",
                }
              : { attribute: "aria-label", contains: true }),
          });
        if (state && !activityHold && first(`words:state:${e.state}`))
          add(`${base}/words/states/${e.state}`, state, place, bar, {
            attribute: "aria-label",
            contains: true,
          });
        add(`${event}/start`, eventWhen(e, now, words), place, bar, {
          attribute: "aria-label",
          contains: true,
        });
        if (e.end)
          add(`${event}/end`, eventWhen(e, now, words), place, bar, {
            attribute: "aria-label",
            contains: true,
          });
        if (words && e.end && first("words:to"))
          add(`${base}/words/to`, words.to, place, bar, {
            attribute: "aria-label",
            contains: true,
          });
        if (words && !e.end && first("words:now"))
          add(`${base}/words/now`, words.now, place, bar, {
            attribute: "aria-label",
            contains: true,
          });
        const where = opened(`popover ${lane.id}:${e.id}`, bar);
        const title = activityHold ? `${activityHold.words.held} · ${e.label}` : runName(lane, e);
        add(`${event}/label`, title, where, `${popover} h3`, {
          canon: (value) => (value === title || value === eventText(e) ? e.label : value),
        });
        if (e.detail && !activityHold)
          add(`${event}/detail`, e.detail, where, `${popover} > p`, { contains: true });
        if (e.likely) add(`${event}/likely`, e.likely, where, `${popover} .opened-body-effect`);
        const opening = environmentOpening(
          snapshot,
          { kind: "event", id: `${lane.id}:${e.id}` },
          range,
        );
        if (e.trigger && opening?.trigger === e.trigger)
          add(`${event}/trigger`, e.trigger, where, ".popover .env-trigger");
        const effect = opening?.content.effect;
        if (effect && effect === e.meaning)
          add(`${event}/meaning`, effect, where, `${popover} .opened-body-effect`);
        if (effect && effect === e.meaningReady)
          add(`${event}/meaningReady`, effect, where, `${popover} .opened-body-effect`);
        if (activityHold && words && first("words:from"))
          add(`${base}/words/from`, words.from, where, `${popover} > p`, { contains: true });
        if (activityHold)
          add(`${base}/activity/words/held`, activityHold.words.held, where, `${popover} h3`, {
            contains: true,
          });
        // The popover says when the event ran without its length, which the bar's name carries.
        const ran = (element: Element) =>
          activityHold
            ? (element.textContent ?? "").replace(`${words?.from ?? ""} `, "")
            : (element.textContent ?? "").split(" · ").slice(1).join(" · ");
        const length = { read: ran, canon: (value: string) => value.split(" · ")[0] ?? value };
        add(`${event}/start`, eventSpan(e, now, words), where, `${popover} > p`, length);
        if (e.end) add(`${event}/end`, eventSpan(e, now, words), where, `${popover} > p`, length);
        if (lane.id !== "holds") return;
        let offset = 0;
        environment.lanes
          .filter(({ id }) => id !== "holds")
          .forEach((other) => {
            const otherIndex = environment.lanes.indexOf(other);
            other.events.forEach((run, runIndex) => {
              if (!within(range, run.start, run.end, to) || !overlaps(e, run)) return;
              const runPointer = `/briefing/environment/lanes/${otherIndex}/events/${runIndex}`;
              add(
                `${runPointer}/detail`,
                run.detail,
                where,
                `.popover-rows > button:nth-child(${offset + 1})`,
                { contains: true },
              );
              offset += 1;
            });
          });
      });
    });
  }

  briefing.repositories.rows.forEach((repo, index) => {
    repositoryCases(repo, `/briefing/repositories/rows/${index}`, add);
  });

  const releasesPlace = home("Releases", STARTS.releases);
  const ofName = (element: Element) => (element.textContent ?? "").replace(/^SPI /, "");
  releases.lines.forEach((line, index) => {
    const pointer = `/releases/lines/${index}`;
    const row = `tr${at(pointer)}`;
    const month = home(`Release ${line.month}`, STARTS.release(line.month));
    const page = `div${at(pointer)}`;
    add(`${pointer}/name`, line.name, releasesPlace, `${row} button.release-name`, {
      read: ofName,
    });
    add(`${pointer}/notes`, line.notes, releasesPlace, `${row} .notes-chip`, {
      attribute: "data-notes",
    });
    add(`${pointer}/headline`, line.headline, releasesPlace, `${row} td:nth-child(3)`);
    add(`${pointer}/stateText`, line.stateText, releasesPlace, `${row} td:nth-child(4)`);
    const place = ".release-page > :is(section.place, .place-in-tab)";
    const notesTile = `${place} .place-tile:nth-child(1)`;
    add(`${pointer}/name`, line.name, month, ".release-month-head h2", { read: ofName });
    add(`${pointer}/headline`, line.headline, month, `${place} .place-headline`);
    add(`${pointer}/notes`, line.notes, month, `${notesTile} .place-tile-value`, {
      read: (element) => NOTES_STATE[element.textContent ?? ""] ?? "",
    });
    add(`${pointer}/stateText`, line.stateText, month, `${notesTile} .place-tile-counts`);
    line.stats.forEach((stat, at) => {
      const fact = `${page} .pane-fact:nth-child(${at + 1})`;
      add(`${pointer}/stats/${at}/short`, stat.short, month, `${fact} .pane-fact-short`);
      add(`${pointer}/stats/${at}/figure`, stat.figure, month, `${fact} strong`);
      add(`${pointer}/stats/${at}/label`, stat.label, month, `${fact} > div`);
      add(`${pointer}/stats/${at}/anchor`, stat.anchor, month, fact, { attribute: "data-anchor" });
    });
    line.keyChanges.forEach((change, at) => {
      add(
        `${pointer}/keyChanges/${at}`,
        change,
        month,
        `${page} section[aria-label="Key changes"] li:nth-child(${at + 1})`,
      );
    });
  });

  cases.push(...releaseSectionCases(snapshot, releasesPlace));

  // A queue item the service page's reading drew, with no other home, is exempted leaf by leaf.
  const serviceOf = new Map(
    snapshot.readings.flatMap(({ anchor, content }) =>
      anchor.kind === "service"
        ? (content?.items ?? []).map(({ id }) => [id, anchor.id] as const)
        : [],
    ),
  );
  const owners = items.flatMap(([pointer, item]) => {
    const service =
      serviceOf.get(item.id) ??
      (item.cls === "PORT" ? item.ids.find((id) => id.startsWith("port:"))?.slice(5) : undefined);
    return service ? [{ pointer, service }] : [];
  });
  for (const leaf of coverage(snapshot, cases).uncovered) {
    const owner = owners.find(({ pointer }) => leaf.startsWith(`${pointer}/`));
    if (owner)
      cases.push({
        pointer: leaf,
        value: "",
        home: home(`Service ${owner.service} · Reading`, STARTS.service(owner.service)),
        selector: "",
        exempt: RETIRED_SERVICE_READING,
      });
  }
  return cases;
}

function repositoryCases(
  repo: Repo,
  pointer: string,
  addCase: (
    pointer: string,
    value: unknown,
    where: Home,
    selector: Selector,
    extra?: Partial<Reach>,
  ) => void,
) {
  const service = repo.name !== "osdu-spi" && repo.name !== "osdu-spi-stack";
  const add: typeof addCase = (pointer, value, where, selector, extra = {}) =>
    addCase(pointer, value, where, selector, {
      ...extra,
      ...(service ? { exempt: RETIRED_SERVICE_REPOSITORY } : {}),
      ...(repo.name === "osdu-spi" && !pointer.endsWith("/repo")
        ? { exempt: RETIRED_TEMPLATE_DETAILS }
        : {}),
    });
  type Section = Repo["sections"][number];
  type Line = Section["lines"][number];
  const everySection = repo.name === "osdu-spi-stack";
  const drawn = repo.sections
    .map((section, index) => ({ section, index }))
    .filter(({ section }) => everySection || section.lines.length > 0);
  const sectionAt = (container: string, index: number) => (root: ParentNode) =>
    root.querySelectorAll(container)[drawn.findIndex((entry) => entry.index === index)];
  const within =
    (section: (root: ParentNode) => Element | undefined, selector: string) => (root: ParentNode) =>
      section(root)?.querySelector(selector);
  const lineAt =
    (section: (root: ParentNode) => Element | undefined, lines: string, index: number) =>
    (root: ParentNode) =>
      section(root)?.querySelectorAll(lines)[index];
  const part =
    (line: (root: ParentNode) => Element | undefined, selector: string) => (root: ParentNode) =>
      line(root)?.querySelector(selector);

  let where: Home;
  let sub: Selector;
  let note: Selector;
  let section: (index: number) => (root: ParentNode) => Element | undefined;
  let title: (section: (root: ParentNode) => Element | undefined) => Selector;
  let count: (section: (root: ParentNode) => Element | undefined) => Selector;
  let line: (
    section: (root: ParentNode) => Element | undefined,
    index: number,
  ) => (root: ParentNode) => Element | undefined;
  let parts: {
    tag: string;
    text: string;
    sub: string;
    upstream: (line: Line) => Partial<Reach> & { selector: string };
  };
  if (repo.name === "osdu-spi") {
    where = lensHome("Template · Details");
    const lead = `.template-repo-lead${at(pointer)}`;
    sub = `${lead} .template-line-sub`;
    note = "p.template-note";
    section = (index) => sectionAt(".template-repo-section", index);
    title = (s) => (root) => {
      const h3 = s(root)?.querySelector("h3");
      return h3 ?? undefined;
    };
    count = (s) => within(s, "h3 .inbox-section-count");
    line = (s, index) => lineAt(s, "ul.template-lines > li", index);
    parts = {
      tag: ".template-line-tag",
      text: ".template-line-text",
      sub: ".template-line-sub",
      upstream: () => ({ selector: ":scope", attribute: "data-upstream" }),
    };
  } else if (repo.name === "osdu-spi-stack") {
    where = lensHome("Environment · Stack repository");
    sub = (root) => root.querySelector(`${at(`${pointer}/title`)} + p.env-muted`);
    note = ".env-repository > p.env-muted:last-child";
    section = (index) => sectionAt(".env-repo-section", index);
    title = (s) => within(s, "h3");
    count = (s) => within(s, "h3 > small");
    line = (s, index) => lineAt(s, ".env-repo-line", index);
    parts = {
      tag: ".env-repo-tag",
      text: ".env-repo-line-text",
      sub: ".env-repo-line-text + small",
      upstream: () => ({ selector: "small:last-child" }),
    };
  } else {
    where = lensHome(`Service ${repo.name} · Repository`);
    const scope = '[data-section="repository"]';
    sub = `${scope} [aria-label=${quote(`${repo.name} repository`)}] .service-row-sub`;
    note = `${scope} p.service-empty`;
    section = (index) => sectionAt(`${scope} .service-repo-section`, index);
    title = (s) => within(s, ".repo-section-title > span:first-child");
    count = (s) => within(s, ".repo-section-title > span:nth-child(2)");
    line = (s, index) => lineAt(s, ".service-row", index);
    parts = {
      tag: ".service-tag",
      text: ".service-row-title",
      sub: ".service-row-sub",
      upstream: () => ({ selector: ".service-row-body", attribute: "data-upstream" }),
    };
  }
  if (repo.repo)
    add(
      `${pointer}/repo`,
      repo.repo,
      repo.name === "osdu-spi" ? TEMPLATE_MENU : where,
      ".repo-menu-head",
    );
  if (repo.sub) add(`${pointer}/sub`, plainTitle(repo.sub), where, sub);
  if (repo.note) add(`${pointer}/note`, repo.note, where, note);
  drawn.forEach(({ section: entry, index }) => {
    const s = section(index);
    const base = `${pointer}/sections/${index}`;
    const titled = title(s);
    add(`${base}/title`, entry.title, where, titled, {
      read: (element) =>
        (element.tagName === "H3" ? ownText(element) : (element.textContent ?? "")).trim(),
    });
    add(`${base}/count`, entry.count, where, count(s), { contains: true });
    if (entry.rest) add(`${base}/rest`, entry.rest, where, count(s), { contains: true });
    entry.lines.forEach((value, at) => {
      const l = line(s, at);
      const linePointer = `${base}/lines/${at}`;
      add(`${linePointer}/tag`, value.tag, where, part(l, parts.tag));
      add(`${linePointer}/text`, plainTitle(value.text), where, part(l, parts.text));
      if (value.sub) add(`${linePointer}/sub`, plainTitle(value.sub), where, part(l, parts.sub));
      if (value.upstream) {
        const { selector, ...extra } = parts.upstream(value);
        add(
          `${linePointer}/upstream`,
          extra.attribute ? "true" : "upstream",
          where,
          (root) => (selector === ":scope" ? l(root) : l(root)?.querySelector(selector)),
          extra,
        );
      }
    });
  });
}

type Add = (
  pointer: string,
  value: unknown,
  where: Home,
  selector: Selector,
  extra?: Partial<Reach>,
) => void;

/** Each focus and rest item, with its pointer. */
export function briefingItems(briefing: ViewSnapshot["briefing"]) {
  return [
    ...briefing.focus.map((item, index) => [`/briefing/focus/${index}`, item] as const),
    ...briefing.rest.map((item, index) => [`/briefing/rest/${index}`, item] as const),
  ];
}

/** A member's row: its line's own row when it is the only member, else its line on its group's card. */
export const memberRow = (line: string, member: number, single: boolean) =>
  single
    ? `.yours-row${at(line)}`
    : `.yours-row${at(line)} .row-card-line${at(`${line}/members/${member}`)}`;

/** The row a member is drawn in: its own, or its group's, whose card holds it. */
export const memberHome = (line: string, member: number, single: boolean, id: string) =>
  single ? memberRow(line, member, single) : `.yours-row${at(line)}[data-member-ids~=${quote(id)}]`;

/** A row's card: its trigger, and the card a click pins open. */
const cardOf = (row: string) => ({
  click: `${row} .row-card-trigger`,
  opened: `${row} .row-card[data-pinned]`,
});

function currentAge(fallback: string, since: string | undefined): string {
  if (!since) return ageInOneUnit(fallback) ?? fallback;
  const minutes = Math.max(1, Math.floor(Math.abs(Date.now() - Date.parse(since)) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

type Line = NonNullable<ViewSnapshot["briefing"]["lines"]>[number];

/** Where as its row draws it: the one fork, or how many. */
function whereOf(line: Line) {
  const names = [...new Set(line.forks ?? line.members.map(({ fork }) => fork))].filter(
    (fork) => fork !== "fleet",
  );
  return names.length === 1
    ? (names[0] ?? line.subject)
    : `${names.length} ${names.length === 1 ? "fork" : "forks"}`;
}

/** Today's Blocked and To do: each line's row, and a sub-row per member of a group. */
export function tableCases(snapshot: ViewSnapshot): Reach[] {
  const cases: Reach[] = [];
  const add: Add = (pointer, value, where, selector, extra = {}) => {
    cases.push({ pointer, value: String(value), home: where, selector, ...extra });
  };
  const items = briefingItems(snapshot.briefing);
  (snapshot.briefing.lines ?? []).forEach((line, index) => {
    const pointer = `/briefing/lines/${index}`;
    const head = `.yours-row${at(pointer)}`;
    const single = line.members.length === 1 && !line.rollout;
    const card = cardOf(head);
    const carded = home(`Today, ${line.id} card`, STARTS.today, card.click);
    const named = `${head} .yours-where > .today-fork-name, ${head} .yours-where > .row-card > .row-card-trigger`;
    const headline = `${head} .yours-what [data-pointer="${pointer}/headline"]`;
    add(`${pointer}/id`, line.id, TODAY, head, { attribute: "data-line-id" });
    add(
      `${pointer}/section`,
      line.section,
      TODAY,
      (root) => root.querySelector(head)?.closest("section"),
      { attribute: "data-section" },
    );
    const where = whereOf(line);
    add(`${pointer}/where`, where, TODAY, named, { derived: true });
    if (where === line.subject) add(`${pointer}/subject`, line.subject, TODAY, named);
    add(`${pointer}/headline`, plainTitle(line.headline), TODAY, headline, { attribute: "title" });
    add(`${pointer}/what`, plainTitle(line.what ?? line.headline), TODAY, headline);
    if (line.icon)
      add(`${pointer}/icon`, line.icon, TODAY, `${head} .today-tile`, {
        read: (element) => {
          const path = element.querySelector("path")?.getAttribute("d");
          return Object.entries(ICONS).find(([, drawn]) => drawn === path)?.[0] ?? "";
        },
      });
    line.status?.forEach(({ n, word, atLeast }, status) => {
      const pair =
        status === 0
          ? `${head} .yours-status .yours-n1`
          : `${head} .yours-status .yours-n2:nth-of-type(${status + 1})`;
      add(`${pointer}/status/${status}/n`, n, TODAY, `${pair} b`, {
        read: (element) =>
          element.textContent === "?" ? "0" : (element.textContent?.replace(/\+$/, "") ?? ""),
      });
      add(`${pointer}/status/${status}/word`, word, TODAY, `${pair} > span`);
      if (atLeast !== undefined)
        add(`${pointer}/status/${status}/atLeast`, atLeast, TODAY, `${pair} b`, {
          read: (element) =>
            element.textContent === "?" || element.textContent?.endsWith("+") === true
              ? "true"
              : "false",
        });
    });
    if (line.rollout) {
      const item = items.find(([, entry]) => entry.id === "rollout");
      if (item?.[1].origin)
        add(`${item[0]}/origin`, item[1].origin, TODAY, head, {
          attribute: "data-origin",
          opens: card,
        });
    }
    line.rollout?.withoutPr.forEach((fork, at_) => {
      add(
        `${pointer}/rollout/withoutPr/${at_}`,
        fork,
        carded,
        `${head} .row-card-line[data-fork=${quote(fork)}]`,
        { attribute: "data-fork" },
      );
    });
    if (line.age)
      add(
        `${pointer}/age`,
        currentAge(
          line.age,
          line.members.reduce<string | undefined>(
            (oldest, member) =>
              member.since && (!oldest || Date.parse(member.since) < Date.parse(oldest))
                ? member.since
                : oldest,
            undefined,
          ),
        ),
        TODAY,
        `${head} .yours-${line.deadline ? "due" : "when"}`,
        { contains: true, ...(line.deadline ? { attribute: "data-tip" } : {}) },
      );
    if (line.deadline)
      add(
        `${pointer}/deadline/reason`,
        plainTitle(timedText(line.deadline.reason, { hint: false })),
        TODAY,
        `${head} .yours-due`,
        {
          attribute: "aria-label",
          contains: true,
        },
      );
    if (line.detail ?? line.proved)
      add(`${pointer}/detail`, line.detail ?? line.proved, TODAY, `${head} .yours-what small`, {
        contains: true,
      });
    line.rollout?.tally?.forEach(({ state, forks }, at_) => {
      forks.forEach((fork, i) => {
        const segment = `${head} .today-rollout-seg[data-fork=${quote(fork)}]`;
        add(`${pointer}/rollout/tally/${at_}/forks/${i}`, fork, TODAY, segment, {
          attribute: "data-fork",
        });
        if (i === 0)
          add(`${pointer}/rollout/tally/${at_}/state`, state, TODAY, segment, {
            attribute: "data-state",
          });
      });
    });
    const opened = single ? TODAY : carded;
    line.members.forEach((member, at_) => {
      const base = `${pointer}/members/${at_}`;
      const row = memberRow(pointer, at_, single);
      const TODAY = opened;
      add(`${base}/id`, member.id, TODAY, row, { attribute: "data-item-id" });
      const fork = single ? line.subject : member.fork;
      const opens = {
        opens: single
          ? card
          : {
              click: `${row} .today-fork-name`,
              place: { kind: "service", id: member.fork } as Destination,
            },
      };
      for (const [item, entry] of items) {
        if (entry.id !== member.id && !member.ids.includes(entry.id)) continue;
        if (entry.origin)
          add(`${item}/origin`, entry.origin, TODAY, row, {
            attribute: "data-origin",
            contains: true,
            ...opens,
          });
        if (entry.scope === fork)
          add(`${item}/scope`, entry.scope, TODAY, `${row} .today-fork-name`, opens);
      }
      if (member.age)
        add(
          `${base}/age`,
          currentAge(member.age, member.since),
          TODAY,
          single ? `${row} .yours-${line.deadline ? "due" : "when"}` : `${row} .row-card-note`,
          {
            contains: true,
            ...(single && line.deadline ? { attribute: "data-tip" } : {}),
          },
        );
      if (member.station)
        add(`${base}/station`, member.station, TODAY, row, { attribute: "data-station" });
      if (member.gate) {
        const gateHome =
          member.home === "engineering"
            ? home("Template", STARTS.engineering)
            : member.home === "environment"
              ? home("Environment", STARTS.environment)
              : undefined;
        if (gateHome) {
          add(`${base}/gate/state`, member.gate.state, gateHome, `${row} .today-gate-mark`, {
            attribute: "data-state",
          });
          if (member.gate.text)
            add(`${base}/gate/text`, member.gate.text, gateHome, `${row} .today-gate-mark`, {
              attribute: "aria-label",
            });
        }
      }
      if (member.primary)
        add(
          `${base}/primary/url`,
          member.primary.url,
          TODAY,
          single ? `${row} .yours-open a` : `${row} .row-card-links a`,
          { attribute: "href" },
        );
    });
  });
  return cases;
}

const LOWER_DESTINATIONS: Readonly<Record<string, Destination>> = {
  line: STARTS.forks.route,
  environment: { kind: "environment" },
  engineering: { kind: "engineering-system" },
  upstream: { kind: "upstream" },
  releases: { kind: "releases" },
  security: { kind: "security" },
};

const PLACE_LINKS: Readonly<Record<string, string>> = {
  "Forks ›": "line",
  "Environment ›": "environment",
  "Template ›": "engineering",
  "Upstream ›": "upstream",
  "Releases ›": "releases",
  "Security ›": "security",
};
const placeOf = (element: Element) => PLACE_LINKS[element.textContent ?? ""] ?? "";
const known = (element: Element) => (element.textContent ?? "").replace(/[+?]$/, "");

/** The words Activity gives each outcome of a workflow that ran, in the order it draws them. */
const RAN_WORDS = [
  ["failed", "failed"],
  ["done", "merged"],
  ["occupied", "new"],
  ["waiting", "to approve"],
  ["empty", "unchanged"],
  ["unknown", "unclear"],
] as const;
type HistoryCount = NonNullable<
  ViewSnapshot["briefing"]["today"]
>["history"]["rows"][number]["counts"][number];
const ranAt = ({ kind, count }: HistoryCount) =>
  count > 0 ? RAN_WORDS.findIndex(([ran]) => ran === kind) : -1;

/** Automation and Activity on Yours, each row's fields and the place it opens, with the fleet flow and Backlog. */
export function lowerCases(snapshot: ViewSnapshot): Reach[] {
  const today = snapshot.briefing.today;
  if (!today) return [];
  const cases: Reach[] = [];
  const add: Add = (pointer, value, where, selector, extra = {}) => {
    cases.push({ pointer, value: String(value), home: where, selector, ...extra });
  };
  const base = "/briefing/today";
  const row = (section: string, id: string) =>
    `[data-section="${section}"] .yours-row[data-row=${quote(id)}]`;
  today.moving.forEach((entry, index) => {
    const pointer = `${base}/moving/${index}`;
    const tr = row("moving", entry.id);
    const destination = LOWER_DESTINATIONS[entry.place];
    add(`${pointer}/id`, entry.id, TODAY, tr, { attribute: "data-row" });
    if (!entry.link)
      add(`${pointer}/place`, entry.place, TODAY, `${tr} .yours-place`, {
        read: placeOf,
        ...(destination ? { opens: { click: `${tr} .yours-place`, place: destination } } : {}),
      });
    if (entry.fork) add(`${pointer}/fork`, entry.fork, TODAY, `${tr} .yours-where`);
    const what = entry.noun ?? entry.what ?? entry.label;
    for (const key of ["noun", "what", "label"] as const)
      if (entry[key] === what)
        add(`${pointer}/${key}`, what, TODAY, `${tr} .yours-what`, { contains: true });
    if (entry.detail) add(`${pointer}/detail`, entry.detail, TODAY, `${tr} .yours-what small`);
    if (entry.at)
      add(`${pointer}/at`, entry.at, TODAY, `${tr} .yours-when time`, { attribute: "dateTime" });
    else add(`${pointer}/count`, entry.count, TODAY, `${tr} .yours-n1 b`, { read: known });
    if (entry.link)
      add(`${pointer}/link/url`, entry.link.url, TODAY, `${tr} .yours-open a`, {
        attribute: "href",
      });
    if (entry.age)
      add(`${pointer}/age`, `${ageInOneUnit(entry.age)} ago`, TODAY, `${tr} .yours-when`);
    entry.notRead?.forEach((gap, at) => {
      add(`${pointer}/notRead/${at}`, gap, TODAY, `${tr} .today-gap`, {
        attribute: "data-tip",
        contains: true,
      });
    });
  });
  const { history } = today;
  const span = '[data-section="history"] .yours-window';
  const basis = (element: Element) => {
    const words = element.getAttribute("data-tip") ?? "";
    if (words.startsWith("Since you last looked, ")) return "seen";
    if (words.startsWith("As far back as the runs read, ")) return "history-short";
    if (words.startsWith("The 24 hours to ")) return "stale";
    return words === "The last 24 hours" ? "fallback" : "";
  };
  const time = (iso: string) => clockTime(iso, { hint: false });
  add(`${base}/history/basis`, history.basis, TODAY, span, { read: basis });
  if (history.basis === "seen" || history.basis === "history-short")
    add(`${base}/history/from`, time(history.from), TODAY, span, {
      attribute: "data-tip",
      contains: true,
    });
  else if (history.asOf)
    add(`${base}/history/asOf`, time(history.asOf), TODAY, span, {
      attribute: "data-tip",
      contains: true,
    });
  history.rows.forEach((entry, index) => {
    const pointer = `${base}/history/rows/${index}`;
    const ran = entry.counts
      .filter((count) => ranAt(count) >= 0)
      .sort((one, other) => ranAt(one) - ranAt(other));
    if (!ran.length) return;
    const tr = row("history", `history:${entry.workflow}`);
    add(`${pointer}/workflow`, entry.workflow, TODAY, tr, {
      read: (element) => element.getAttribute("data-row")?.replace(/^history:/, "") ?? "",
      opens: {
        click: `${tr} .yours-place`,
        place: {
          kind: entry.workflow === "sync" ? "upstream" : "engineering-system",
        },
      },
    });
    if (entry.at)
      add(`${pointer}/at`, entry.at, TODAY, `${tr} .yours-when time`, { attribute: "dateTime" });
    ran.forEach((count, nth) => {
      const leaf = `${pointer}/counts/${entry.counts.indexOf(count)}`;
      const pair =
        nth === 0 ? `${tr} .yours-n1` : `${tr} .yours-status > .yours-n2:nth-of-type(${nth + 1})`;
      add(`${leaf}/count`, count.count, TODAY, `${pair} b`, { read: known });
      add(`${leaf}/kind`, count.kind, TODAY, `${pair} > span`, {
        read: (element) => RAN_WORDS.find(([, word]) => word === element.textContent)?.[0] ?? "",
      });
      add(`${leaf}/tone`, count.tone, TODAY, pair, {
        read: (element) =>
          element.querySelector("[class^=yours-word-]")?.className.replace("yours-word-", "") ??
          "neutral",
      });
      count.names.forEach((name, i) => {
        add(`${leaf}/names/${i}`, name, TODAY, pair, { attribute: "title", contains: true });
      });
    });
  });
  fleetCases(today, add);
  forkCases(today, snapshot, add);
  causeCases(today, add);
  return cases;
}

type Summary = NonNullable<ViewSnapshot["briefing"]["today"]>;

/** A cell's count from its own words; a dot, ⌀ or a word about rows held reads 0. */
const cellCount = (pattern: RegExp) => (element: Element) =>
  element
    .querySelector(".fleet-value")
    ?.textContent?.replace(/\u00a0/g, " ")
    .match(pattern)?.[1] ?? "0";
const STATION_COUNTS: Readonly<Record<string, RegExp>> = {
  upstream: /^(\d+)\+? stopped/,
  sync: /^(\d+)\+?.* open/,
  integration: /^(\d+)\+?.* open/,
};

/** The fleet flow on Yours: each station's and door's figure, the forks behind it, and where it opens. */
function fleetCases(today: Summary, add: Add) {
  const { fleet } = today;
  if (!fleet) return;
  const base = "/briefing/today/fleet";
  const forks = (pointer: string, selector: string, lists: Record<string, readonly string[]>) => {
    for (const [key, list] of Object.entries(lists))
      list.forEach((fork, at) => {
        add(`${pointer}/${key}/${at}`, fork, TODAY, selector, {
          read: (element) =>
            element.querySelector(".fleet-hit")?.getAttribute("title") ??
            element.getAttribute("title") ??
            "",
          contains: true,
        });
      });
  };
  fleet.stations.forEach((figure, index) => {
    const pointer = `${base}/stations/${index}`;
    const station = `.fleet-cell[data-station=${quote(figure.id)}]`;
    add(`${pointer}/id`, figure.id, TODAY, station, { attribute: "data-station" });
    if (figure.id === "main")
      add(`${pointer}/count`, figure.count, TODAY, station, {
        read: (element) =>
          (element.textContent ?? "")
            .replace(/\u00a0/g, " ")
            .match(/(\d+)\+? passing/)
            ?.slice(1)
            .find(Boolean) ?? "0",
      });
    else
      add(`${pointer}/count`, figure.count, TODAY, station, {
        read: cellCount(STATION_COUNTS[figure.id] ?? /^(\d+)/),
      });
    const {
      forks: counted,
      notRead,
      stopped,
      red,
      inProgress,
      waitingOnClock,
      waitingOnPerson,
      behind = [],
    } = figure;
    const listed = {
      forks: counted,
      stopped,
      red,
      inProgress,
      waitingOnClock,
      waitingOnPerson,
      behind,
    };
    forks(pointer, station, listed);
    notRead.forEach((fork, at) => {
      const gap: Selector = (root) =>
        [...root.querySelectorAll<HTMLElement>(".evidence-not-read li")].find((row) =>
          row.textContent?.includes(fork),
        );
      add(`${pointer}/notRead/${at}`, fork, EVIDENCE, gap, { contains: true });
    });
  });
  fleet.doors.forEach((figure, index) => {
    const pointer = `${base}/doors/${index}`;
    const door = `.fleet-cell[data-door=${quote(figure.id)}]`;
    add(`${pointer}/id`, figure.id, TODAY, door, { attribute: "data-door" });
    add(`${pointer}/count`, figure.count, TODAY, door, {
      read: cellCount(/^(\d+)\+? (?:open|to dispatch|to review)/),
    });
    forks(pointer, door, { forks: figure.forks });
    figure.notRead.forEach((fork, at) => {
      const gap: Selector = (root) =>
        [...root.querySelectorAll<HTMLElement>(".evidence-not-read li")].find((row) =>
          row.textContent?.includes(fork),
        );
      add(`${pointer}/notRead/${at}`, fork, EVIDENCE, gap, { contains: true });
    });
    const { owed, target, coverage } = figure;
    if (coverage) {
      const readTitle = (element: Element) =>
        element.querySelector(".fleet-hit")?.getAttribute("title") ??
        element.getAttribute("title") ??
        "";
      add(`${pointer}/coverage/target`, coverage.target, TODAY, door, {
        read: (element) => readTitle(element).match(/ on ([^;]+);/)?.[1] ?? "",
      });
      add(`${pointer}/coverage/merged`, coverage.merged, TODAY, door, {
        read: (element) => readTitle(element).match(/(\d+) merged/)?.[1] ?? "0",
      });
      add(`${pointer}/coverage/checking`, coverage.checking, TODAY, door, {
        read: (element) => readTitle(element).match(/(\d+) checking/)?.[1] ?? "0",
      });
      add(`${pointer}/coverage/of`, coverage.of, TODAY, door, {
        read: (element) => readTitle(element).match(/checking of (\d+)/)?.[1] ?? "0",
      });
      add(`${pointer}/coverage/read`, coverage.read, TODAY, door, {
        read: (element) => String(readTitle(element).includes("coverage read")),
      });
      add(`${pointer}/coverage/complete`, coverage.complete, TODAY, door, {
        read: (element) => String(readTitle(element).includes(", complete")),
      });
    }
    if (owed) {
      add(`${pointer}/owed/dispatch`, owed.dispatch, TODAY, door, {
        read: cellCount(/^(\d+)\+? to dispatch/),
      });
      if (!owed.dispatch)
        add(`${pointer}/owed/review`, owed.review, TODAY, door, {
          read: cellCount(/^(\d+)\+? to review/),
        });
    }
    if (!target) return;
    add(`${pointer}/target/kind`, target.kind, TODAY, door, {
      read: (element) =>
        element.hasAttribute("data-target") && element.getAttribute("data-door") !== "template"
          ? "cause"
          : "station",
    });
    if (target.kind === "station")
      add(`${pointer}/target/station`, target.station, TODAY, door, { attribute: "data-door" });
    else
      add(`${pointer}/target/row`, target.row, TODAY, door, {
        attribute: "data-target",
        opens: {
          click: `${door} .fleet-hit`,
          place: { kind: "today", station: figure.id } as Destination,
        },
      });
  });
  const environment = '.fleet-cell[data-station="environment"]';
  add(`${base}/environment/state`, fleet.environment.state, TODAY, environment, {
    read: (element) =>
      element.classList.contains("fleet-cell--unknown")
        ? "unread"
        : /\bReady\b/.test(element.querySelector(".fleet-value")?.textContent ?? "")
          ? "ready"
          : /^Maintenance/.test(element.querySelector(".fleet-value")?.textContent ?? "")
            ? "maintenance"
            : "",
  });
  if (fleet.environment.state !== "unread" && fleet.environment.version)
    add(`${base}/environment/version`, fleet.environment.version, TODAY, environment, {
      read: (element) =>
        element.querySelector(".fleet-sub")?.textContent ??
        element.querySelector(".fleet-value")?.textContent?.replace(", Ready", "") ??
        "",
      contains: true,
    });
  if (
    fleet.environment.state !== "unread" &&
    fleet.environment.lanes !== undefined &&
    fleet.environment.notRead
  )
    add(`${base}/environment/lanes`, fleet.environment.lanes, TODAY, environment, {
      read: (element) =>
        element.querySelector(".fleet-sub")?.textContent?.match(/(\d+) lanes? busy/)?.[1] ?? "0",
    });
  fleet.environment.notRead?.forEach((fork, at) => {
    add(`${base}/environment/notRead/${at}`, fork, TODAY, `${environment} .today-gap`, {
      attribute: "data-tip",
      contains: true,
    });
  });
  fleet.notRead?.forEach((text, at) => {
    const pointer = `${base}/notRead/${at}`;
    const row: Selector = (root) =>
      [...root.querySelectorAll<HTMLElement>(".evidence-not-read li")].find(
        (element) => element.textContent?.replace(/^⌀ /, "").trim() === text,
      );
    add(pointer, text, EVIDENCE, row, {
      read: (element) => element.textContent?.replace(/^⌀ /, "").trim() ?? "",
    });
  });
  fleet.gaps?.forEach((gap, at) => {
    const pointer = `${base}/gaps/${at}`;
    const row: Selector = (root) =>
      root.querySelectorAll<HTMLElement>(".evidence-not-read li")[at] ?? null;
    add(`${pointer}/id`, gap.id, EVIDENCE, row, {
      read: (element) => decodeURIComponent(element.id.replace(/^today-gap-/, "")),
    });
    add(`${pointer}/fork`, gap.fork, EVIDENCE, row, {
      read: (element) => element.textContent?.replace(/^⌀ /, "").split("'s ")[0] ?? "",
    });
    const words: Record<(typeof gap.parts)[number], string> = {
      upstream: "upstream",
      pulls: "pull requests",
      runs: "runs",
      deployment: "deployment",
      Upstream: "Upstream",
      "Sync PR": "Sync PR",
      "Sync PRs": "Sync PRs",
      Integration: "Integration",
      "Integration PRs": "Integration PRs",
      Main: "Main",
      "Template PRs": "Template PRs",
      "Release PRs": "Release PRs",
      "Dependabot PRs": "Dependabot PRs",
      "Other PRs": "Other PRs",
    };
    gap.parts.forEach((part, partAt) => {
      add(`${pointer}/parts/${partAt}`, part, EVIDENCE, row, {
        read: (element) => (element.textContent?.includes(words[part]) ? part : ""),
      });
    });
    add(`${pointer}/text`, gap.text, EVIDENCE, row, {
      read: (element) => element.textContent?.replace(/^⌀ /, "").trim() ?? "",
    });
  });
}

/** Backlog: a fork cause's row on Overview, a program repository's on its own tab, each card's forks. */
function causeCases(today: Summary, add: Add) {
  const { causes } = today;
  if (!causes) return;
  const base = "/briefing/today/causes";
  causes.rows.forEach((cause, index) => {
    const pointer = `${base}/rows/${index}`;
    const tr = `.yours-row[data-cause][data-row=${quote(cause.id)}]`;
    const where = !cause.repository
      ? TODAY
      : cause.home === "engineering"
        ? home("Template", STARTS.engineering)
        : home("Environment", STARTS.environment);
    const missed = causeNotRead(causes, cause);
    const { one, forks, programOnly, count } = causeRow(cause, missed);
    const several = !one && forks.length > 1;
    const lone = one ?? (programOnly && cause.forks.length === 1 ? cause.forks[0] : undefined);
    const trigger = `${tr} .row-card-trigger`;
    const carded = home(`${where.name}, Backlog ${cause.id} card`, where.start, trigger);
    add(`${pointer}/id`, cause.id, where, tr, { attribute: "data-row" });
    add(`${pointer}/kind`, cause.kind, where, tr, { attribute: "data-cause" });
    const title = plainTitle(cause.headline);
    const ownUnread = cause.repository
      ? cause.forks.some(({ notRead }) => notRead)
      : causes.notRead[cause.kind].length > 0;
    add(
      `${pointer}/headline`,
      cause.repository
        ? cause.count === 1 && !ownUnread
          ? title.replace(/s$/, "")
          : title
        : cause.kind === "other" && title !== "Other PRs"
          ? title.replace(/^chore(?:\([^)]*\))?:\s*/i, "")
          : count === 1 && !ownUnread
            ? title.replace(/s$/, "")
            : title,
      where,
      `${tr} .yours-what`,
      { contains: true },
    );
    if (cause.age)
      add(`${pointer}/age`, `${ageInOneUnit(cause.age)} ago`, where, `${tr} .yours-when`);
    if (cause.retainedFrom)
      add(`${pointer}/retainedFrom`, cause.retainedFrom, where, `${tr} .yours-when time`, {
        attribute: "dateTime",
      });
    for (const lane of ["spi", "upstream"] as const)
      if (cause.split)
        add(
          `${pointer}/split/${lane}`,
          cause.split[lane],
          where,
          `${tr} .yours-status [data-tip]`,
          {
            read: (element) =>
              (lane === "spi" ? /^(\d+) SPI/ : /(\d+) upstream$/).exec(
                element.getAttribute("data-tip") ?? "",
              )?.[1] ?? "",
          },
        );
    const groupUnread = cause.forks.some(({ group }) => group === undefined || group === "unknown");
    const legacy = cause.forks.some(({ group }) => group === undefined);
    const countUnread = cause.count === 0 && (groupUnread || ownUnread);
    add(`${pointer}/count`, cause.count, where, `${tr} .yours-n1 b`, {
      read: known,
      blank: legacy || countUnread,
    });
    add(`${pointer}/forkCount`, legacy ? 0 : cause.forkCount, where, tr, {
      attribute: "data-fork-count",
    });
    if (cause.place && !cause.home)
      add(`${pointer}/place`, cause.place, where, `${tr} .yours-place`, { read: placeOf });
    if (cause.home && cause.repository)
      add(`${pointer}/home`, cause.home, where, '.today-tab[aria-selected="true"]', {
        read: (element) =>
          ({ template: "engineering", stack: "environment" })[
            element.getAttribute("data-today-tab") ?? ""
          ] ?? "",
      });
    else if (cause.home)
      add(`${pointer}/home`, cause.home, where, `${tr} .yours-place`, { read: placeOf });
    if (cause.repository)
      add(`${pointer}/repository`, cause.repository, where, tr, { attribute: "data-repository" });
    if (cause.detail) add(`${pointer}/detail`, cause.detail, where, `${tr} .yours-what small`);
    cause.forks.forEach(({ fork, group, notRead, objects }, at) => {
      const inCard = several && (!notRead || objects.length > 0);
      const named =
        cause.kind === "alert" || cause.kind === "issue" || new Set(missed.map(sourceOf)).size <= 4;
      const listed = (root: ParentNode) =>
        [...root.querySelectorAll<HTMLElement>(".evidence-not-read li")].find((item) =>
          item.textContent?.includes(fork),
        );
      const [selector, extra]: [Selector, Partial<Reach>] = inCard
        ? [
            `${tr} .yours-where .row-card-line[data-fork=${quote(fork)}]`,
            { attribute: "data-fork" },
          ]
        : notRead && named
          ? [`${tr} .today-gap`, { attribute: "data-tip", contains: true }]
          : notRead
            ? [listed, { contains: true }]
            : [`${tr} .yours-where .today-fork-name`, {}];
      const at_ = inCard ? carded : notRead && !named ? EVIDENCE : where;
      add(`${pointer}/forks/${at}/fork`, fork, at_, selector, extra);
      if (group) add(`${pointer}/forks/${at}/group`, group, at_, selector, { read: () => group });
      if (notRead)
        add(`${pointer}/forks/${at}/notRead`, notRead, at_, selector, {
          read: (element) =>
            String(
              !!element.closest(".today-gap, .evidence-not-read") ||
                !!element.querySelector(".row-card-what")?.textContent?.includes("not read whole"),
            ),
        });
    });
    const cardFoot = several || (lone && lone.objects.length > 1 && cause.kind !== "alert");
    const objects = cause.forks.flatMap(({ objects }) => objects);
    const urlOf = new Map(objects.map(({ id, url }) => [id, url]));
    const lineOf = (url: string | undefined) => (root: ParentNode) =>
      [...root.querySelectorAll(`${tr} .row-card-line`)].find((line) =>
        line.querySelector(`a[href=${quote(url ?? "")}]`),
      );
    const labelOf = (label: string) => (root: ParentNode) =>
      [...root.querySelectorAll(`${tr} .row-card-label`)].find(
        (element) => element.textContent === label,
      );
    const at_ = cardFoot ? carded : where;
    cause.groups?.forEach(({ label, objects: ids }, group) => {
      const leaf = `${pointer}/groups/${group}`;
      if (label)
        add(
          `${leaf}/label`,
          plainTitle(label),
          at_,
          cardFoot ? labelOf(label) : `${tr} .yours-what`,
          cardFoot ? {} : { contains: true },
        );
      ids.forEach((id, i) => {
        const url = urlOf.get(id);
        add(`${leaf}/objects/${i}`, id, at_, cardFoot ? lineOf(url) : `${tr} .yours-open`, {
          read: (element) => (element.querySelector(`a[href=${quote(url ?? "")}]`) ? id : ""),
        });
      });
    });
    cause.forks.forEach(({ objects }, f) => {
      objects.forEach(({ what, url, id }, o) => {
        if (!what) return;
        const label = cause.groups?.find(({ objects }) => objects.includes(id))?.label;
        add(
          `${pointer}/forks/${f}/objects/${o}/what`,
          plainTitle(what),
          at_,
          !cardFoot ? `${tr} .yours-what` : what === label ? labelOf(label) : lineOf(url),
          { contains: true },
        );
      });
    });
    if (cause.remainder)
      for (const section of ["blocked", "waiting"] as const) {
        const n = cause.remainder[section];
        const words = section === "blocked" ? "Blocked" : "To do";
        add(`${pointer}/remainder/${section}`, n, cardFoot ? carded : where, tr, {
          read: (element) =>
            new RegExp(`(\\d+) more in ${words}`).exec(
              element.querySelector(".row-card-foot")?.textContent ?? "",
            )?.[1] ?? "",
          blank: n === 0,
        });
      }
    if (cause.rules)
      for (const which of ["mostAlerts", "mostForks"] as const)
        for (const key of ["name", "count"] as const)
          add(
            `${pointer}/rules/${which}/${key}`,
            cause.rules[which][key],
            carded,
            `${tr} .row-card-lead`,
            { contains: true },
          );
  });
  for (const [kind, sources] of Object.entries(causes.notRead)) {
    const row = causes.rows.find((cause) => cause.kind === kind && !cause.repository);
    const gap = `${
      row
        ? `.yours-row[data-cause][data-row=${quote(row.id)}]`
        : `.yours-row[data-unread=${quote(kind)}]`
    } .today-gap`;
    const named = kind === "alert" || kind === "issue" || new Set(sources.map(sourceOf)).size <= 4;
    sources.forEach((source, at) => {
      const pointer = `${base}/notRead/${kind}/${at}`;
      if (named)
        add(pointer, sourceOf(source), TODAY, gap, { attribute: "data-tip", contains: true });
      else
        add(
          pointer,
          sourceOf(source),
          EVIDENCE,
          (root) =>
            [...root.querySelectorAll<HTMLElement>(".evidence-not-read li")].find((item) =>
              item.textContent?.includes(sourceOf(source)),
            ),
          { contains: true },
        );
    });
  }
}

const sourceOf = (name: string) => name.split(":")[0] ?? name;

/** The focus or rest item a leaf belongs to. */
function itemAt(pointer: string, { briefing }: Leaves) {
  const [, list, index] = pointer.match(/^\/briefing\/(focus|rest)\/(\d+)\//) ?? [];
  return list === "focus" || list === "rest" ? briefing[list][Number(index)] : undefined;
}

const FLEET = "/briefing/today/fleet";
const FOLD_FIGURES = `${FLEET}/forks/rest`;

function forkCases(today: Summary, snapshot: ViewSnapshot, add: Add) {
  const fleet = today.fleet;
  if (!fleet) return;
  const { yours, stopped, rest } = fleet.forks;
  const sorted = sortForks(snapshot, fleet);
  const forkCase = (pointer: string, fork: string, group: string, where: Home) =>
    add(pointer, fork, where, `[data-fork-group=${group}] tr[data-fork=${quote(fork)}] th button`);
  for (const [index, fork] of yours.entries())
    forkCase(`${FLEET}/forks/yours/${index}`, fork, "yours", FORKS);
  const blocked = blockedForks(snapshot, fleet);
  for (const [index, fork] of stopped.entries())
    if (blocked.includes(fork))
      add(
        `${FLEET}/forks/stopped/${index}`,
        fork,
        FORKS,
        "[data-today-tab=forks] .today-tab-count",
        {
          attribute: "title",
          contains: true,
        },
      );
    else
      add(
        `${FLEET}/forks/stopped/${index}`,
        fork,
        FORKS,
        `[data-fork-group] tr[data-fork=${quote(fork)}] th button`,
      );
  for (const [index, fork] of rest.forks.entries()) {
    const group = sorted.holding.includes(fork)
      ? "holding"
      : sorted.unread.includes(fork)
        ? "unread"
        : "quiet";
    forkCase(`${FOLD_FIGURES}/forks/${index}`, fork, group, FORKS);
  }
}

/** Item leaves Today draws at the item's place rather than on Today itself, each with its reason. */
export const AT_PLACE: Readonly<Record<string, Exemption>> = {
  "row-names-forks": {
    patterns: ["/briefing/focus/#/scope", "/briefing/rest/#/scope"],
    reason:
      "spicode-djg.10: a Today row names the forks it covers (13 forks), not core's scope; the template rollout's scope shows at Template",
    when: (_value, { pointer, snapshot }) => {
      const item = itemAt(pointer, snapshot);
      return (snapshot.briefing.lines ?? []).some(
        ({ subject, members, rollout }) =>
          (rollout && item?.id === "rollout") ||
          members.some(
            ({ id, ids, fork }) =>
              item !== undefined &&
              (id === item.id || ids.includes(item.id)) &&
              (members.length === 1 ? subject : fork) !== item.scope,
          ),
      );
    },
  },
};

/** Leaves the window draws nowhere by design, each with the reason or the bead that owns it. */
export const EXEMPTIONS: Readonly<Record<string, Exemption>> = {
  "today-moving-fields": {
    patterns: [
      "/briefing/today/moving/#/count",
      "/briefing/today/moving/#/names/#",
      "/briefing/today/moving/#/station",
    ],
    reason:
      "spicode-mknz.6: a scheduled row reads its flow cell's own figure, whose hover names the forks; station only routes",
    when: (_value, { pointer, snapshot }) =>
      !pointer.endsWith("/count") ||
      snapshot.briefing.today?.moving[Number(pointer.split("/")[4])]?.at !== undefined,
  },
  "today-history-did-not-run": {
    patterns: ["count", "kind", "tone", "names/#"].map(
      (leaf) => `/briefing/today/history/rows/#/counts/#/${leaf}`,
    ),
    reason: "spicode-mknz.6: Activity lists only what ran",
    when: (_value, { pointer, snapshot }) => {
      const [, , , , , row, , count] = pointer.split("/");
      const held = snapshot.briefing.today?.history.rows[Number(row)]?.counts[Number(count)];
      return held !== undefined && ranAt(held) < 0;
    },
  },
  "today-history-words": {
    patterns: [
      "/briefing/today/history/rows/#/label",
      "/briefing/today/history/rows/#/place",
      "/briefing/today/history/rows/#/counts/#/label",
    ],
    reason:
      "spicode-mknz.6: Activity names each workflow's job and outcome in Today's words, and opens Upstream or Template",
  },
  "environment-place-name": {
    patterns: ["/briefing/environment/words/place"],
    reason:
      "spicode-fs6m.4: Environment opens whole as Today's Stack tab, whose tab names the page; inside Today a place has no title row of its own",
  },
  "security-fresh": {
    patterns: ["/briefing/places/#/fresh/itemIds/#"],
    reason:
      "The Security page draws the pane's rules and no new-items list; each new Briefing item keeps its Today row",
    when: (_value, { pointer, snapshot }) =>
      snapshot.briefing.places?.[Number(pointer.split("/")[3])]?.place === "security",
    pending: true,
  },
  "legacy-line": {
    patterns: ["/briefing/places/#/fresh/itemIds/#"],
    reason:
      "D5: Forks shows Service Home station words and the current Yours rows after the Line sheet retired",
    when: (_value, { pointer, snapshot }) =>
      snapshot.briefing.places?.[Number(pointer.split("/")[3])]?.place === "line",
    pending: true,
  },
  ...TEMPLATE_TAB_EXEMPTIONS,
  "fold-readings": {
    patterns: [`${FOLD_FIGURES}/doors/#/count`, `${FOLD_FIGURES}/stations/#/count`],
    reason: "spicode-h3f8: Forks has no fold; each quiet fork's row carries its own counts",
  },
  "fold-figure-detail": {
    patterns: [
      ...[
        "id",
        "forks/#",
        "notRead/#",
        "stopped/#",
        "red/#",
        "inProgress/#",
        "waitingOnClock/#",
        "waitingOnPerson/#",
        "behind/#",
      ].map((field) => `${FOLD_FIGURES}/stations/#/${field}`),
      ...["id", "forks/#", "notRead/#"].map((field) => `${FOLD_FIGURES}/doors/#/${field}`),
    ],
    reason:
      "Forks has no fold. Figure keys and membership are in the fleet flow and individual Forks rows",
    pending: true,
  },
  "upstream-place": {
    patterns: [
      "/briefing/nextSyncAt",
      "/briefing/horizon/headline",
      ...[
        "kind",
        "title",
        "sub",
        "when",
        "next",
        "exposed/#",
        "certain/#/fork",
        "certain/#/state",
        "possible/#/fork",
        "possible/#/state",
      ].map((leaf) => `/briefing/themes/#/${leaf}`),
    ],
    reason:
      "spicode-c0or: the Upstream place draws core's own stages (upstreamPlace); the Horizon headline and themes stay in the briefing and no surface draws them",
  },
  "next-sync-beside-behind": {
    patterns: [`${FLEET}/nextSyncAt`],
    reason:
      "The settled fleet flow keeps every cell's shape and draws no next-sync time; the Upstream place owns cadence.",
  },
  "today-join": {
    patterns: ["/briefing/repositories/rows/#/sections/#/lines/#/onToday/rel"],
    reason:
      "spicode-djg.25: a line's source or companion join to its Today member is marked alike; rel names which",
  },
  "can-wait-piles": {
    patterns: [
      "id",
      "label",
      "place",
      "notRead/#",
      ...["count", "kind", "label", "tone", "names/#", "urls/#"].map((leaf) => `counts/#/${leaf}`),
    ].map((leaf) => `/briefing/today/canWait/#/${leaf}`),
    reason:
      "spicode-mw0.12: Today's Can wait draws core's causes; the piles stay only as the opened body's counted Can wait URLs",
  },
  "cause-objects": {
    patterns: [
      "forks/#/count",
      ...["id", "url", "label", "age", "since", "count"].map((leaf) => `forks/#/objects/#/${leaf}`),
    ].map((leaf) => `/briefing/today/causes/rows/#/${leaf}`),
    reason:
      "spicode-oxj0: a cause's card draws each object as its PR pill beside its fork, in the kit's words rather than these leaves",
  },
  "program-finished-requests": {
    patterns: ["/briefing/today/causes/finished/#"],
    reason:
      "spicode-fs6m.3: osdu-spi's merged and closed PRs only clear a thread's pending request; no row draws them",
    pending: true,
  },
  "today-moving-time": {
    patterns: ["/briefing/today/moving/#/time"],
    reason:
      "spicode-djg.10: a moving row with an instant draws `at` through the window's clock; core's words show only without one",
    when: (_value, { pointer, snapshot }) =>
      snapshot.briefing.today?.moving[Number(pointer.split("/")[4])]?.at !== undefined,
  },
  "today-history-window": {
    patterns: ["/briefing/today/history/from"],
    reason:
      "spicode-djg.10: Activity names a fallback window the last 24 hours, and a stale one by the time it runs to",
    when: (_value, { snapshot }) =>
      !["seen", "history-short"].includes(snapshot.briefing.today?.history.basis ?? ""),
  },
  "today-ready-release": {
    patterns: [
      "/releases/today/ready/#/name",
      "/releases/today/ready/#/number",
      "/releases/today/ready/#/url",
    ],
    reason:
      "spicode-djg.10: Can wait's ready to merge count names the ready release PR, from the same queue",
  },
  "today-horizon": {
    patterns: [
      ...["nextSyncCount", "heldCount", "heldPrCount", "currentForkCount"].map(
        (leaf) => `/briefing/horizon/compact/${leaf}`,
      ),
      ...[
        "upstream/count",
        "upstream/text",
        "nextSync/at",
        "nextSync/count",
        "nextSync/services/#",
        "nextSync/text",
        "held/count",
        "held/prs/#/service",
        "held/prs/#/pr/number",
        "held/prs/#/pr/url",
        "held/prs/#/pr/inspect",
        "held/services/#",
        "held/text",
        "forks/services/#",
        "forks/text",
        "wontLand/#/service",
        "wontLand/#/reason",
        "wontLand/#/count",
        "wontLand/#/text",
      ].map((leaf) => `/briefing/horizon/stages/${leaf}`),
      ...[
        "id",
        "kind",
        "token",
        "services/#/service",
        "services/#/stage",
        "services/#/at",
        "services/#/pr/number",
        "services/#/pr/url",
        "services/#/pr/inspect",
        "needsYou",
        "mark",
        "verb",
        "itemIds/#",
        "text",
      ].map((leaf) => `/briefing/horizon/cards/#/${leaf}`),
      ...["needYouCards", "toWatchCards", "surfaceItems", "text"].map(
        (leaf) => `/briefing/horizon/counts/${leaf}`,
      ),
      ...["itemIds/#", "count", "services/#/service", "services/#/count", "text"].map(
        (leaf) => `/briefing/horizon/owed/${leaf}`,
      ),
    ],
    reason:
      "spicode-djg.10: Today no longer draws On the horizon (X7); each item it held is a row on Today or listed at its place (PS-19)",
  },
  "today-place-cards": {
    patterns: [
      ...["place", "mark", "tone", "figure", "line", "reason", "caveat", "areas/#"].map(
        (leaf) => `/briefing/places/#/${leaf}`,
      ),
      ...["unread/areas/#", "itemIds/#"].map((leaf) => `/briefing/places/#/${leaf}`),
      ...[
        "kind",
        "slots/#/service",
        "slots/#/state",
        "slots/#/origin",
        "slots/#/text",
        "stopped/#",
        "horizon/count",
        "horizon/text",
        "lanes/#/lane",
        "lanes/#/state",
        "lanes/#/green",
        "lanes/#/total",
        "lanes/#/text",
        "greenSince",
        "target",
        "columns/#/service",
        "columns/#/count",
        "columns/#/text",
        "program/count",
        "program/text",
      ].map((leaf) => `/briefing/places/#/visual/${leaf}`),
    ],
    reason:
      "spicode-djg.10: Today no longer draws place cards (X8); the sidebar and each place's head carry their status, and a new item keeps its chip at its place",
  },
  "today-releases": {
    patterns: [
      "/releases/today/versions/#/text",
      "/releases/today/versions/#/state",
      "/releases/today/platform/text",
      "/releases/today/readyLine",
      "/releases/today/unread/areas/#",
    ],
    reason:
      "spicode-djg.10: Today no longer draws Releases (X7); Releases draws each version and the platform from their own fields, and Can wait counts the release PRs",
  },
  "today-member-home": {
    patterns: ["/briefing/lines/#/members/#/home"],
    reason:
      "Core's routing key for place head counts and steppers; members.test.tsx checks the partition on every fixture",
  },
  "today-lines": {
    patterns: [
      "/briefing/lines/#/cause",
      "/briefing/lines/#/deadline/at",
      "/briefing/lines/#/effect",
      "/briefing/lines/#/members/#/cause",
      "/briefing/lines/#/members/#/deadline/at",
      "/briefing/lines/#/members/#/deadline/reason",
      "/briefing/lines/#/members/#/effect",
      "/briefing/lines/#/members/#/evidence/areas/#",
      "/briefing/lines/#/members/#/evidence/attributed",
      "/briefing/lines/#/members/#/fork",
      "/briefing/lines/#/members/#/ids/#",
      "/briefing/lines/#/members/#/primary/kind",
      "/briefing/lines/#/members/#/primary/label",
      "/briefing/lines/#/members/#/since",
      "/briefing/lines/#/members/#/steps/#",
      "/briefing/lines/#/members/#/subject",
      "/briefing/lines/#/steps/#",
    ],
    reason:
      "spicode-djg.9: these line fields show only in a row's opened body (spicode-djg.8), or are core's join keys",
  },
  "today-row-words": {
    patterns: ["/briefing/lines/#/forks/#"],
    reason:
      "Where draws core's fork total or one fork; the individual fork names are only needed when a group opens",
  },
  "today-row-subject": {
    patterns: ["/briefing/lines/#/subject"],
    reason: "spicode-mknz.6: Where counts the row's forks where core's subject words them",
    when: (_value, { pointer, snapshot }) => {
      const line = snapshot.briefing.lines?.[Number(pointer.split("/")[3])];
      return line !== undefined && whereOf(line) !== line.subject;
    },
  },
  transport: {
    patterns: [
      "/briefing/focus/#/id",
      "/briefing/focus/#/ids/#",
      "/briefing/focus/#/evidence/#/url",
      "/briefing/rest/#/id",
      "/briefing/rest/#/ids/#",
      "/briefing/rest/#/evidence/#/url",
      "/briefing/themes/#/id",
      "/briefing/themes/#/inspect",
      "/briefing/themes/#/certain/#/url",
      "/briefing/themes/#/possible/#/url",
      "/briefing/themes/#/possible/#/inspect",
      "/briefing/flow/inspect",
      "/briefing/flow/rows/#/inspect",
      "/briefing/flow/also/#/inspect",
      "/briefing/environment/lanes/#/id",
      "/briefing/environment/lanes/#/events/#/id",
      "/briefing/environment/borrows/#/id",
      "/briefing/repositories/first",
      "/briefing/repositories/rows/#/id",
      "/briefing/repositories/rows/#/sections/#/lines/#/id",
      "/briefing/repositories/rows/#/sections/#/lines/#/url",
      "/briefing/repositories/rows/#/sections/#/lines/#/onToday/id",
      "/releases/lines/#/id",
    ],
    reason: "Transport: ids, inspect ids and links the window keys rows and opens Detail with",
  },
  styling: {
    patterns: [
      "/briefing/focus/#/attention",
      "/briefing/rest/#/attention",
      "/briefing/themes/#/tone",
      "/briefing/flow/tiles/#/tone",
      "/briefing/flow/rows/#/ready/tone",
      "/briefing/flow/rows/#/plan/tone",
      "/briefing/flow/rows/#/plan/kind",
      "/briefing/flow/rows/#/line/#/tone",
      "/briefing/flow/rows/#/next/tone",
      "/briefing/flow/rows/#/next/strong",
      "/briefing/environment/facts/#/tone",
      "/briefing/repositories/template/tone",
      "/briefing/repositories/facts/#/tone",
      "/briefing/repositories/rows/#/tone",
      "/briefing/repositories/rows/#/cells/changes/tone",
      "/briefing/repositories/rows/#/cells/dependabot/tone",
      "/briefing/repositories/rows/#/cells/issues/tone",
      "/briefing/repositories/rows/#/cells/issues/fade",
      "/briefing/repositories/rows/#/cells/vulnerabilities/tone",
      "/briefing/repositories/rows/#/cells/codeScanning/tone",
      "/briefing/repositories/rows/#/sections/#/lines/#/tone",
      "/releases/lines/#/open",
    ],
    reason: "Styling and grouping metadata, drawn as tone, order or a data attribute",
  },
  "empty-run": {
    patterns: ["/briefing/ambient/inProgress/items", "/briefing/ambient/inProgress/text"],
    reason: "An empty In progress run draws no heading and no 0 count (today-design 'Calm first')",
    when: (value) => value === 0 || value === "0 in 0",
  },
  "item-chips": {
    patterns: ["/briefing/focus/#/age", "/briefing/rest/#/age"],
    reason:
      "Only a Needs you card draws an item's own age chip; a decision, a horizon card and an Ambient line carry their own figures (today-design 'Words and visuals')",
    when: (_value, { pointer, snapshot }) => itemAt(pointer, snapshot)?.attention !== "interrupt",
  },
  "empty-failing-run": {
    patterns: ["/briefing/ambient/failing/items", "/briefing/ambient/failing/text"],
    reason: "A run with no lines draws nothing, never an empty heading (today-design 'Calm first')",
  },
  "releases-reading": {
    patterns: ["/releases/reading"],
    reason: "Read state: ReleaseMonth words it as its status line, not as a field",
  },
  verb: {
    patterns: ["/briefing/focus/#/verb", "/briefing/rest/#/verb"],
    reason:
      "Only a Needs you card draws an item's verb; the rest wait for actions to ship (PS-04, CO-05; spicode-t1k.56)",
    when: (_value, { pointer, snapshot }) => itemAt(pointer, snapshot)?.attention !== "interrupt",
  },
  "unset-flag": {
    patterns: ["/briefing/focus/#/owned", "/briefing/rest/#/owned", "/briefing/flow/next/quiet"],
    reason: "An unset flag draws nothing",
    when: (value) => value === false,
  },
  axis: {
    patterns: ["/briefing/environment/to"],
    reason: "The 24-hour timeline's right edge and reference clock",
  },
  "environment-activity-words": {
    patterns: ["borrow", "missed", "byHand"].map(
      (field) => `/briefing/environment/activity/words/${field}`,
    ),
    reason: "No day of the recorded week has a single borrow, a missed nightly or a manual run.",
    when: (_value, { pointer, snapshot }) => {
      const env = snapshot.briefing.environment;
      const word = pointer.split("/").at(-1);
      if (word === "borrow") {
        const counts = daysOf(env).map(
          ({ start, end }) =>
            env.borrows?.filter((borrow) => {
              const at = Date.parse(borrow.start);
              return at >= start && at < end;
            }).length ?? 0,
        );
        return !counts.includes(1);
      }
      return activitiesOf(env).every(
        (activity) => !activity?.legend.some(([mark]) => mark === word),
      );
    },
  },
  "environment-retired-stack-words": {
    patterns: [
      "/briefing/environment/line",
      "/briefing/environment/lineParts/#",
      "/briefing/environment/lineParts/#/text",
      "/briefing/environment/lineParts/#/tone",
      "/briefing/environment/words/allForks",
      "/briefing/environment/words/fewerForks",
      "/briefing/environment/words/none",
      "/briefing/environment/words/noneDay",
      "/briefing/environment/activity/words/overlap",
      "/briefing/environment/activity/words/estimated",
      "/briefing/environment/activity/words/estimatedNote",
      "/briefing/environment/activity/words/unknown",
      "/briefing/environment/borrows/#/estimated",
      ...["text", "parts/#", "parts/#/text", "parts/#/tone", "note", "late"].flatMap((leaf) => [
        `/briefing/environment/lanes/#/last/${leaf}`,
        `/briefing/environment/lanes/#/lasts/#/${leaf}`,
      ]),
      "/briefing/environment/lanes/#/lasts/#/from",
      "/briefing/environment/lanes/#/lasts/#/to",
    ],
    reason:
      "spicode-ab2m: Stack's title line, Up and Last reset replace the facts line and each lane's last run; an empty lane draws only its label, the 7-day view one Borrows row, and the Activity row no summary or overlap and estimated marks",
    pending: true,
  },
  "environment-old-borrow-kinds": {
    patterns: ["/briefing/environment/activity/segments/#/kind"],
    reason: "spicode-ab2m: an older snapshot's overlap and estimated segments draw as borrowed",
    when: (value) => value === "overlap" || value === "estimated",
    pending: true,
  },
  "environment-unseen-words": {
    patterns: ["/briefing/environment/words/run"],
    reason: "A run pill's label, which no surface draws; the pill shows its kind",
  },
  "environment-quiet-words": {
    patterns: [
      "/briefing/environment/words/now",
      "/briefing/environment/words/upstream",
      "/briefing/environment/words/states/running",
      "/briefing/environment/words/states/cancelled",
    ],
    reason:
      "The recorded week has no open run or hold, no upstream stack line and no running or cancelled run.",
    when: (_value, { pointer, snapshot }) => {
      const env = snapshot.briefing.environment;
      const events = env.lanes.flatMap(({ events }) => events);
      const word = pointer.split("/").at(-1);
      if (word === "now") return events.every(({ end }) => end !== undefined);
      if (word === "running" || word === "cancelled")
        return !events.some(
          ({ state }) => state === (word === "running" ? "running" : "cancelled"),
        );
      return !snapshot.briefing.repositories.rows.some(({ sections }) =>
        sections.some(({ lines }) => lines.some(({ upstream }) => upstream)),
      );
    },
  },
  "environment-activity-partition": {
    patterns: ["kind", "start", "end"].map(
      (field) => `/briefing/environment/activity/segments/#/${field}`,
    ),
    reason:
      "The partition places maintenance and idle time. The row labels the whole hold and long idle gaps.",
    when: (_value, { pointer, snapshot }) => {
      const index = Number(/segments\/(\d+)/.exec(pointer)?.[1]);
      const kind = snapshot.briefing.environment.activity?.segments[index]?.kind;
      return kind === "maintenance" || kind === "idle";
    },
  },
  "environment-held-lane": {
    patterns: [
      "/briefing/environment/lanes/#/label",
      "/briefing/environment/lanes/#/events/#/detail",
    ],
    reason:
      "The Held lane feeds Detail and legacy snapshots. The Activity row opens holds on the place.",
    when: (_value, { pointer, snapshot }) => {
      const env = snapshot.briefing.environment;
      const index = Number(/lanes\/(\d+)/.exec(pointer)?.[1]);
      return !!env.activity && env.lanes[index]?.id === "holds";
    },
  },
  "environment-live-selection": {
    patterns: ["/briefing/environment/status/live/#/id"],
    reason: "Transport: the deployment id opens the live borrow",
    pending: true,
  },
  "environment-legacy-facts": {
    patterns: [
      "/briefing/environment/facts/#/label",
      "/briefing/environment/facts/#/figure",
      "/briefing/environment/facts/#/sub",
    ],
    reason:
      "The default briefing keeps the legacy tile fields. Stack and the Environment flow cell draw the running version from environment.status and the fleet.",
  },
  "environment-legacy-deployable": {
    patterns: ["/briefing/environment/deployable"],
    reason:
      "Legacy: Stack and the Environment flow cell draw the environment's state from environment.status and the fleet; no sidebar row draws it.",
  },
  "environment-retired-folds": {
    patterns: [
      "/briefing/environment/headline",
      "/briefing/environment/words/runs",
      "/briefing/flow/mode",
      "/briefing/flow/headline",
      "/briefing/flow/sub",
      "/briefing/flow/tiles/#/label",
      "/briefing/flow/tiles/#/value",
      "/briefing/flow/tiles/#/sub",
      "/briefing/flow/tiles/#/meter/busy",
      "/briefing/flow/tiles/#/meter/cap",
      "/briefing/flow/plan/title",
      "/briefing/flow/plan/lines/#/label",
      "/briefing/flow/plan/lines/#/text",
      "/briefing/flow/plan/note",
      "/briefing/flow/plan/button",
      "/briefing/flow/next/title",
      "/briefing/flow/next/text",
      "/briefing/flow/next/button",
      "/briefing/flow/also/#/text",
      "/briefing/flow/schedule/title",
      "/briefing/flow/schedule/text",
    ],
    reason:
      "spicode-8q6.11: Environment draws neither the run headline nor the legacy flow context. The status, facts and lanes give the run reading. Today and Upstream show the syncs in their own projections.",
  },
  "item-moves": {
    patterns: [
      "/briefing/focus/#/actor",
      "/briefing/rest/#/actor",
      "/briefing/focus/#/subject",
      "/briefing/rest/#/subject",
      "/briefing/focus/#/evidence/#/kind",
      "/briefing/rest/#/evidence/#/kind",
    ],
    reason:
      "spicode-djg.1: who moves next, the subject and link kinds are core's; Today groups by them in spicode-djg.6 and draws link kinds in spicode-djg.7",
  },
  "evidence-label": {
    patterns: ["/briefing/focus/#/evidence/#/label", "/briefing/rest/#/evidence/#/label"],
    reason: "spicode-t1k.218: item evidence links render on no surface",
  },
  "since-undrawn": {
    patterns: [
      "/briefing/since/basis",
      "/briefing/since/from",
      "/briefing/since/asOf",
      "/briefing/since/rows/#/workflow",
      "/briefing/since/rows/#/label",
      "/briefing/since/rows/#/countText",
      "/briefing/since/rows/#/slots/#/service",
      "/briefing/since/rows/#/slots/#/state",
      "/briefing/since/rows/#/slots/#/text",
      "/briefing/since/rows/#/slots/#/origin",
    ],
    reason:
      "spicode-f0s.47: briefing.since stays in the contract and no surface draws it (PS-03; spicode-eib ruling R2)",
  },
  "today-row-item": {
    patterns: ["/briefing/focus/#/verb", "/briefing/focus/#/age"],
    reason:
      "spicode-djg.9: an Interrupt on Today is its line's row, with no verb (X1) and its object's age (S)",
    when: (_value, { pointer, snapshot }) => {
      const item = snapshot.briefing.focus[Number(pointer.split("/")[3])];
      return (
        item?.attention === "interrupt" &&
        !!snapshot.briefing.lines?.some(({ members }) => members.some(({ id }) => id === item.id))
      );
    },
  },
  "today-decisions": {
    patterns: [
      "/briefing/decisions/items",
      "/briefing/decisions/text",
      "/briefing/decisions/groups/#/id",
      "/briefing/decisions/groups/#/theme",
      "/briefing/decisions/groups/#/itemIds/#",
      "/briefing/decisions/groups/#/verb",
      "/briefing/decisions/groups/#/text",
      "/briefing/decisions/groups/#/scope/#/service",
      "/briefing/decisions/groups/#/scope/#/pr/number",
      "/briefing/decisions/groups/#/scope/#/pr/url",
      "/briefing/decisions/groups/#/scope/#/pr/inspect",
    ],
    reason:
      "spicode-djg.9: Blocked and Waiting on you replace Decisions waiting; core's lines group the same items (X1, X2)",
  },
  verdict: {
    patterns: ["/briefing/verdict/text", "/briefing/verdict/mark"],
    reason: "spicode-djg.10: Today's lede is the date only (X3); it draws no verdict",
  },
  "briefing-voice": {
    patterns: ["/briefing/headline", "/briefing/summary", "/briefing/doctor/state"],
    reason: "spicode-t1k.219: the briefing headline, summary and doctor have no home yet",
  },
  "route-key": {
    patterns: ["/releases/lines/#/month"],
    reason: "The key the window routes a release month's place by (#release/<month>)",
  },
};

/** Rows that share one home, one click and one target, so each opener is clicked once. */
export function openerCases(rows: readonly Reach[]) {
  const groups = new Map<string, Map<Selector | undefined, Reach[]>>();
  for (const row of rows) {
    const { click, ...target } = row.opens ?? { click: undefined };
    const key = JSON.stringify([row.home.name, target]);
    const clicks = groups.get(key) ?? new Map<Selector | undefined, Reach[]>();
    groups.set(key, clicks.set(click, [...(clicks.get(click) ?? []), row]));
  }
  return [...groups.values()]
    .flatMap((clicks) => [...clicks.values()])
    .map((rows) => ({ name: `${rows[0]?.pointer} via ${String(rows[0]?.opens?.click)}`, rows }));
}

/** Every primitive leaf under /briefing and /releases, with its index-free pattern. */
export function leaves(snapshot: Pick<ViewSnapshot, "briefing" | "releases">) {
  const out: { pointer: string; pattern: string; value: unknown }[] = [];
  const walk = (value: unknown, pointer: string) => {
    if (Array.isArray(value))
      for (const [index, entry] of value.entries()) walk(entry, `${pointer}/${index}`);
    else if (value !== null && typeof value === "object")
      for (const [key, entry] of Object.entries(value)) walk(entry, `${pointer}/${key}`);
    else out.push({ pointer, pattern: pointer.replace(/\/\d+(?=\/|$)/g, "/#"), value });
  };
  walk(snapshot.briefing, "/briefing");
  walk(snapshot.releases, "/releases");
  return out;
}

/**
 * Leaves with no case or exemption, cases that point at no leaf, exemption patterns no leaf uses,
 * exemptions on a leaf a case draws, and leaves only partly drawn: each with the tail no surface
 * shows and the bead that owns it.
 */
export function coverage(
  snapshot: Leaves,
  cases: readonly Reach[],
  exemptions: Readonly<Record<string, Exemption>> = EXEMPTIONS,
) {
  const all = leaves(snapshot);
  const pointers = new Set(cases.filter(({ derived }) => !derived).map(({ pointer }) => pointer));
  const used = new Set<string>();
  const drawn: string[] = [];
  const uncovered = all
    .filter(({ pointer, pattern, value }) => {
      const name = Object.entries(exemptions).find(
        ([, exemption]) =>
          exemption.patterns.includes(pattern) &&
          (exemption.when?.(value, { pointer, snapshot }) ?? true),
      )?.[0];
      if (pointers.has(pointer)) {
        if (name) drawn.push(`${name} ${pointer}`);
        return false;
      }
      if (name) used.add(`${name} ${pattern}`);
      return !name;
    })
    .map(({ pointer }) => pointer);
  const values = new Map(all.map(({ pointer, value }) => [pointer, String(value)]));
  const partial = [...pointers].flatMap((pointer) => {
    const rows = cases.filter((row) => row.pointer === pointer);
    if (!rows.every(({ partial }) => partial)) return [];
    const parts = new Set(
      rows.map(({ value, partial }) => `${value}|${partial?.tail}|${partial?.reason}`),
    );
    const [row] = rows;
    if (!row?.partial || parts.size > 1) return [{ pointer, misfit: [...parts] }];
    const full = values.get(pointer) ?? "";
    const fits =
      row.partial.tail !== "" &&
      full.startsWith(row.value) &&
      full.endsWith(row.partial.tail) &&
      row.value.length + row.partial.tail.length < full.length;
    return [
      fits
        ? { pointer, tail: row.partial.tail, reason: row.partial.reason }
        : { pointer, misfit: [...parts] },
    ];
  });
  return {
    uncovered,
    stray: [...pointers].filter((pointer) => !values.has(pointer)),
    drawn,
    stale: Object.entries(exemptions).flatMap(([name, { patterns, pending }]) =>
      pending
        ? []
        : patterns.map((pattern) => `${name} ${pattern}`).filter((entry) => !used.has(entry)),
    ),
    partial,
  };
}

/** Routes the window draws no Briefing or Releases field on, each with its reason. */
export const ROUTE_EXEMPTIONS: Readonly<Record<string, string>> = {
  security: "Security draws the security pane, which is not a Briefing field",
  evidence:
    "Evidence draws reads, areas and not-read lists about Briefing items, never a Briefing field as the home of one",
  service:
    "spicode-mw0.6: a service page draws its fork's home (services[].home), never a Briefing field",
  thread:
    "A thread draws the host's journal and a draft's packed chip, never a Briefing field as the home of one",
};

/** Every registry route, and the strip, less those a case or a named exemption covers. */
export function uncoveredRoutes(
  registry: Registry,
  cases: readonly Reach[],
  exemptions: Readonly<Record<string, string>> = ROUTE_EXEMPTIONS,
) {
  const surfaces = new Set(
    cases.filter(({ exempt }) => !exempt).map(({ home }) => home.start.surface),
  );
  return [...Object.keys(registry.views), ...(registry.strip ? ["strip"] : [])].filter(
    (route) => !surfaces.has(route) && !(route in exemptions),
  );
}
