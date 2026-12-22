// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Issue, Tracker } from "./read.ts";

export const DAY = 864e5;
export const WEEKS = 8;
const WEEK = 7 * DAY;
/** A claim with nothing recorded for this long reads quiet. */
const QUIET = DAY;

export type State =
  | "landed"
  | "closed"
  | "flight"
  | "you"
  | "ready"
  | "waiting"
  | "held"
  | "plan"
  | "unlisted";
export type Review = "back" | "first" | "unread" | "none";

export interface Bead {
  id: string;
  code: string;
  title: string;
  type: string;
  state: State;
  stage: string | null;
  priority: number | null;
  labels: string[];
  epic: string | null;
  assignee: string;
  created: string | null;
  started: string | null;
  updated: string | null;
  closed: string | null;
  closeReason: string;
  lastEvent: string | null;
  quiet: boolean;
  review: Review;
  builders: string[];
  reviewers: string[];
  waitsOn: string[];
  blocks: string[];
  /** Open beads that cannot start until this one closes, however far down. */
  holds: string[];
  holdsEpics: string[];
  foundFrom: string[];
  /** Every other relationship bd recorded, under the heading it reads as. */
  links: { title: string; ids: string[] }[];
  description: string;
  acceptance: string;
  design: string;
  notes: string;
  metadata: Record<string, string>;
  comments: { author: string; at: string | null; text: string }[];
}

export interface Epic {
  id: string;
  code: string;
  title: string;
  labels: string[];
  state: "building" | "allclosed" | "unplanned" | "closed";
  beads: string[];
  counts: Partial<Record<State, number>>;
  created: string | null;
  closed: string | null;
  lastEvent: string | null;
  moving: boolean;
  /** Beads landed on each day that had one, keyed by the start of that day. */
  landings: Record<string, number>;
  /** Open asks, wherever they sit, that hold up this epic or one of its open beads. */
  heldBy: string[];
  /** Beads landed in the seven days before the read, by their own close time. */
  landedThisWeek: number;
}

const time = (value: string | null | undefined): number | null => {
  const at = Date.parse(value ?? "");
  return Number.isFinite(at) ? at : null;
};
const text = (value: unknown): string => (value == null ? "" : String(value).trim());
const latest = (values: (string | null | undefined)[]): string | null => {
  const times = values.map(time).filter((at) => at !== null);
  return times.length ? new Date(Math.max(...times)).toISOString() : null;
};
export function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const high = sorted[mid] as number;
  return sorted.length % 2 ? high : ((sorted[mid - 1] as number) + high) / 2;
}

function metadataOf(issue: Issue): Record<string, string> {
  let raw: unknown = issue.metadata;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw)
      .filter(([, value]) => value != null)
      .map(([key, value]) => [
        key,
        typeof value === "object" ? JSON.stringify(value) : String(value),
      ]),
  );
}

/** A council is recorded as one value, `council:a+b`; Claude ids appear with dots and with dashes. */
export function modelsOf(value: string | undefined): string[] {
  return text(value)
    .replace(/^council:/, "")
    .split(/[+,]/)
    .map((id) => id.trim().replace(/^copilot-/, ""))
    .filter(Boolean)
    .map((id) => (id.startsWith("claude-") ? id.replaceAll(".", "-") : id));
}

const VENDORS: [RegExp, string][] = [
  [/^claude-/, "Anthropic"],
  [/^gpt-/, "OpenAI"],
  [/^gemini-/, "Google"],
  [/^mai-/, "Microsoft"],
  [/^muse-/, "Meta"],
];
export const vendorOf = (model: string): string | null =>
  VENDORS.find(([prefix]) => prefix.test(model))?.[1] ?? null;

const ELSEWHERE = /^\W*(?:from|candidate)\b/i;
const ASKED =
  /\breviews? (?:is |was )?(?:dispatched|requested(?! changes)|pending|sent|starts?|started)\b|\b(?:ready|sent|out|waiting|dispatched) (?:for|to) (?:\w+ )?review\b/i;
const REVIEW =
  /(?<!\bfor )\breview|\bcouncil\b|\bseats?\b|\bsynthesis\b|\bverdict\b|\bread \d|\brecheck\b/i;
const SENT_BACK = [
  /\bno[- ]pass\b|\bnot (?:a )?pass(?:ed)?\b|\brefuted\b|\brework\b|\breview held\b/i,
  /(?<!\bno )\bchanges[- ](?:required|requested)\b|\brequest(?:s|ed)? changes\b/i,
  /\bfix required\b|(?:[:,]|\bverdict) fix\b/i,
  /\bconfirmed-with-changes\b|\breview (?:fail|blocked)\b|[:,] ?\**fail\b/i,
  /^(?:review|round|synthesis)\b[^\n]{0,160}[:,.] blocked\b/i,
  /\bBLOCK(?:ED)?\b/,
];
const BLOCKED_HEAD = /\bblocked [0-9a-f]{8}\b/i;
const FOUND = /\bfindings?\b|\bblockers?\b|\bshoulds?\b|\bverdict\b|\breviewed\b|\bround \d/i;
const AFTER_REVIEW = [
  /^\W*fix[- ]round\b|\bfix[- ]round\b[^.\n]{0,20}(?:pushed|:)/i,
  /(?<!\bno )\bone fix round\b|\brisk:std fix rounds?\b|\bfindings fixed\b/i,
  /\brecheck ?(?:at|by|round|\d)|\bround \d+,? \(?recheck\b|\bafter round 1\b/i,
];
const LATER_ROUND = /\bround [2-9]\b(?!\W*rebase)/i;
const PASS = String.raw`(?:\bpass(?:ed|es)?\b|\bconfirmed\b|\bapproved?\b|\bno blockers?\b)`;
const PASSED = [
  new RegExp(String.raw`^\W*(?:review|synthesis|council)\b[^\n]*?${PASS}`, "i"),
  new RegExp(
    String.raw`(?:(?<!\bfor )\breview(?:ed)?|\bcouncil|\bseats?|\bsynthesis|\bverdict)\b(?:(?!\. )[^\n])*?${PASS}`,
    "i",
  ),
  /^pass recorded\b/i,
];

/** Verdicts are written in prose, so this reads how each comment opens. A bead with none is unread. */
export function reviewOf(issue: Issue, landed: boolean): Review {
  if (!landed || issue.labels?.includes("review:exempt")) return "none";
  let reviewed = false;
  let passed = false;
  for (const comment of issue.comments ?? []) {
    const opening = text(comment?.text).slice(0, 300);
    if (ELSEWHERE.test(opening) || ASKED.test(opening)) continue;
    const says = (words: RegExp[]) => words.some((word) => word.test(opening));
    if (BLOCKED_HEAD.test(opening)) return "back";
    const review = REVIEW.test(opening);
    if (review && says(SENT_BACK)) return "back";
    if ((review || reviewed) && says(AFTER_REVIEW)) return "back";
    if (review && !passed && LATER_ROUND.test(opening)) return "back";
    passed ||= says(PASSED);
    reviewed ||= passed || (review && FOUND.test(opening));
  }
  return passed ? "first" : "unread";
}

/** How each link reads from the bead that records it, and from the bead it names. */
const LINKS: Record<string, [string | null, string | null]> = {
  blocks: [null, null],
  "discovered-from": [null, "Found while working on this"],
  "parent-child": ["Part of", "Its own beads"],
  supersedes: ["Replaced by", "Replaces"],
  related: ["Related", "Related"],
};

function epicTitle(title: string): string {
  return title
    .replace(/^\[epic\]\s*/i, "")
    .replace(/^(?:M\d+\s+\w+|Design pass):\s*/, (prefix) =>
      /^M/.test(prefix) ? prefix.replace(/^M\d+\s+/, "") : "",
    );
}
const shortId = (id: string): string => id.replace(/^[^-]*-/, "");

export function modelTracker(tracker: Tracker) {
  const now = time(tracker.readAt) ?? Date.now();
  const issues = new Map(
    tracker.issues
      .filter((issue) => !issue.labels?.includes("gt:slot"))
      .map((issue) => [issue.id, issue]),
  );
  const ready = new Set(tracker.ready);
  const isOpen = (id: string) => issues.has(id) && issues.get(id)?.status !== "closed";
  const isEpic = (id: string) => issues.get(id)?.issue_type === "epic";
  const linked = (issue: Issue, type: string) =>
    (issue.dependencies ?? [])
      .filter((dependency) => dependency?.type === type)
      .map((dependency) => text(dependency.depends_on_id))
      .filter(Boolean);

  const blocks = new Map<string, string[]>();
  for (const issue of issues.values()) {
    for (const blocker of linked(issue, "blocks")) {
      blocks.set(blocker, [...(blocks.get(blocker) ?? []), issue.id]);
    }
  }
  const epicOf = (issue: Issue): string | null => {
    const seen = new Set([issue.id]);
    for (let parent = linked(issue, "parent-child")[0]; parent && !seen.has(parent); ) {
      if (isEpic(parent)) return parent;
      seen.add(parent);
      const above = issues.get(parent);
      parent = above && linked(above, "parent-child")[0];
    }
    return null;
  };
  const links = new Map<string, Map<string, Set<string>>>();
  const link = (id: string, title: string, other: string) => {
    const own = links.get(id) ?? new Map<string, Set<string>>();
    links.set(id, own.set(title, (own.get(title) ?? new Set()).add(other)));
  };
  for (const issue of issues.values()) {
    for (const type of new Set(issue.dependencies?.map((dependency) => text(dependency.type)))) {
      const [out, back] = LINKS[type] ?? [type, `${type}, from`];
      for (const other of linked(issue, type)) {
        if (out) link(issue.id, out, other);
        if (back) link(other, back, issue.id);
      }
    }
  }
  const linksOf = (id: string, epic: string | null) =>
    [...(links.get(id) ?? [])]
      .map(([title, ids]) => ({
        title,
        ids: [...ids].filter((other) => title !== "Part of" || other !== epic),
      }))
      .filter(({ ids }) => ids.length);
  const heldBy = (id: string) => {
    const seen = new Set([id]);
    const queue = [id];
    for (let next = queue.pop(); next; next = queue.pop()) {
      for (const held of blocks.get(next) ?? []) {
        if (!isOpen(held) || seen.has(held)) continue;
        seen.add(held);
        if (!isEpic(held)) queue.push(held);
      }
    }
    seen.delete(id);
    return [...seen];
  };
  const approved = (epic: string | null) =>
    epic === null || issues.get(epic)?.labels?.includes("breakdown:approved") === true;

  const stateOf = (issue: Issue, landed: boolean, epic: string | null): State => {
    if (landed) return "landed";
    if (issue.status === "closed") return "closed";
    const waits = linked(issue, "blocks").some((id) => !issues.has(id) || isOpen(id));
    const asks = issue.issue_type === "decision" || issue.labels?.includes("human");
    if (issue.status === "in_progress") return "flight";
    if (asks && !waits && issue.status !== "deferred") return "you";
    if (issue.status === "blocked" || issue.status === "deferred") return "held";
    if (waits) return "waiting";
    if (!approved(epic)) return "plan";
    return ready.has(issue.id) ? "ready" : "unlisted";
  };

  const beads: Record<string, Bead> = {};
  for (const issue of issues.values()) {
    if (isEpic(issue.id)) continue;
    const metadata = metadataOf(issue);
    const landed =
      issue.status === "closed" &&
      (Boolean(metadata["land.sha"]) || /^landed\b/i.test(text(issue.close_reason)));
    const epic = epicOf(issue);
    const state = stateOf(issue, landed, epic);
    const stages = (issue.labels ?? []).filter((label) => label.startsWith("stage:"));
    const comments = (issue.comments ?? []).map((comment) => ({
      author: text(comment?.author),
      at: comment?.created_at ?? null,
      text: text(comment?.text),
    }));
    const lastEvent = latest([
      issue.created_at,
      issue.started_at,
      issue.closed_at,
      issue.updated_at,
      ...comments.map((comment) => comment.at),
    ]);
    const held = isOpen(issue.id) ? heldBy(issue.id) : [];
    beads[issue.id] = {
      id: issue.id,
      code: shortId(issue.id),
      title: text(issue.title) || issue.id,
      type: text(issue.issue_type),
      state,
      stage: state === "flight" && stages.length === 1 ? (stages[0] as string).slice(6) : null,
      priority: issue.priority ?? null,
      labels: issue.labels ?? [],
      epic,
      assignee: text(issue.assignee),
      created: issue.created_at ?? null,
      started: issue.started_at ?? null,
      updated: issue.updated_at ?? null,
      closed: issue.closed_at ?? null,
      closeReason: text(issue.close_reason),
      lastEvent,
      quiet: state === "flight" && now - (time(lastEvent) ?? 0) > QUIET,
      review: reviewOf(issue, landed),
      builders: modelsOf(metadata["build.model"]),
      reviewers: modelsOf(metadata["review.model"]),
      waitsOn: linked(issue, "blocks"),
      blocks: blocks.get(issue.id) ?? [],
      holds: held.filter((id) => !isEpic(id)),
      holdsEpics: held.filter(isEpic),
      foundFrom: linked(issue, "discovered-from"),
      links: linksOf(issue.id, epic),
      description: text(issue.description),
      acceptance: text(issue.acceptance_criteria),
      design: text(issue.design),
      notes: text(issue.notes),
      metadata,
      comments,
    };
  }

  const all = Object.values(beads);
  const children = new Map<string | null, Bead[]>();
  for (const bead of all) children.set(bead.epic, [...(children.get(bead.epic) ?? []), bead]);
  const epics: Epic[] = [...issues.values()]
    .filter((issue) => isEpic(issue.id))
    .map((issue) => {
      const own = children.get(issue.id) ?? [];
      const counts: Epic["counts"] = {};
      const landings: Epic["landings"] = {};
      for (const bead of own) {
        counts[bead.state] = (counts[bead.state] ?? 0) + 1;
        const at = bead.state === "landed" ? time(bead.closed) : null;
        if (at === null) continue;
        const day = new Date(new Date(at).setHours(0, 0, 0, 0)).toISOString();
        landings[day] = (landings[day] ?? 0) + 1;
      }
      const lastEvent = latest([
        issue.created_at,
        ...own.flatMap((bead) => [
          bead.created,
          bead.started,
          bead.closed,
          ...bead.comments.map((comment) => comment.at),
        ]),
      ]);
      const open = own.some((bead) => isOpen(bead.id));
      const landedThisWeek = own.filter((bead) => {
        const at = bead.state === "landed" ? time(bead.closed) : null;
        return at !== null && at > now - WEEK && at <= now;
      }).length;
      return {
        id: issue.id,
        code: /^M\d+/.exec(text(issue.title))?.[0] ?? shortId(issue.id),
        title: epicTitle(text(issue.title)),
        labels: issue.labels ?? [],
        state:
          issue.status === "closed"
            ? ("closed" as const)
            : !approved(issue.id)
              ? ("unplanned" as const)
              : own.length && !open
                ? ("allclosed" as const)
                : ("building" as const),
        beads: own.map((bead) => bead.id),
        counts,
        created: issue.created_at ?? null,
        closed: issue.closed_at ?? null,
        lastEvent,
        moving: now - (time(lastEvent) ?? 0) <= WEEK,
        landings,
        heldBy: [] as string[],
        landedThisWeek,
      };
    })
    .sort((a, b) => (time(b.lastEvent) ?? 0) - (time(a.lastEvent) ?? 0));

  const byHolds = (a: Bead, b: Bead) =>
    b.holds.length + b.holdsEpics.length - (a.holds.length + a.holdsEpics.length) ||
    (time(a.created) ?? 0) - (time(b.created) ?? 0);
  const needsYou = all.filter((bead) => bead.state === "you").sort(byHolds);
  const byId = new Map(epics.map((epic) => [epic.id, epic]));
  for (const ask of needsYou) {
    const held = new Set([...ask.holds.map((id) => beads[id]?.epic), ...ask.holdsEpics]);
    for (const id of held) if (id) byId.get(id)?.heldBy.push(ask.id);
  }
  return {
    readAt: tracker.readAt,
    beads,
    epics,
    needsYou: needsYou.map((bead) => bead.id),
    flight: all
      .filter((bead) => bead.state === "flight")
      .sort(
        (a, b) =>
          Number(b.quiet) - Number(a.quiet) ||
          ((time(a.lastEvent) ?? 0) - (time(b.lastEvent) ?? 0)) * (a.quiet ? 1 : -1),
      )
      .map((bead) => bead.id),
    mainBroken: all
      .filter((bead) => bead.labels.includes("main-broken") && isOpen(bead.id))
      .map((bead) => bead.id),
    insights: insightsOf(all, now),
    records: recordsOf(all, epics, issues),
  };
}
export type Model = ReturnType<typeof modelTracker>;

const hoursToLand = (bead: Bead): number | null => {
  const from = time(bead.started);
  const to = time(bead.closed);
  return from === null || to === null || to < from ? null : (to - from) / 36e5;
};

function measure(landed: Bead[]) {
  const hours = landed.map(hoursToLand).filter((value) => value !== null);
  const back = landed.filter((bead) => bead.review === "back").length;
  const read = back + landed.filter((bead) => bead.review === "first").length;
  return {
    landed: landed.length,
    medianHours: median(hours),
    timed: hours.length,
    sentBack: back,
    reviewsRead: read,
    sentBackShare: read ? back / read : null,
  };
}

function insightsOf(all: Bead[], now: number) {
  const landed = all.filter((bead) => bead.state === "landed");
  const first = Math.min(...all.map((bead) => time(bead.created) ?? now));
  const weeks = Array.from({ length: WEEKS }, (_, index) => {
    const from = now - (WEEKS - index) * WEEK;
    const inside = (value: string | null) => {
      const at = time(value);
      return at !== null && at > from && at <= from + WEEK;
    };
    const opened = all.filter((bead) => inside(bead.created));
    const measured = measure(landed.filter((bead) => inside(bead.closed)));
    const tracked = from + WEEK >= first;
    return {
      from: new Date(from).toISOString(),
      ...measured,
      landed: tracked ? measured.landed : null,
      opened: tracked ? opened.length : null,
      foundWhileWorking: tracked ? opened.filter((bead) => bead.foundFrom.length).length : null,
      closed: tracked ? all.filter((bead) => inside(bead.closed)).length : null,
    };
  });
  const ids = new Set(landed.flatMap((bead) => [...bead.builders, ...bead.reviewers]));
  const models = [...ids]
    .map((id) => ({
      id,
      vendor: vendorOf(id),
      ...measure(landed.filter((bead) => bead.builders.includes(id))),
      reviewed: landed.filter((bead) => bead.reviewers.includes(id)).length,
    }))
    .sort((a, b) => b.landed - a.landed || b.reviewed - a.reviewed);
  const open = all.filter((bead) => bead.state !== "landed" && bead.state !== "closed");
  const ages = open.flatMap((bead) => {
    const at = time(bead.created);
    return at === null ? [] : [(now - at) / DAY];
  });
  const breaks = all.filter((bead) => bead.labels.includes("main-broken"));
  const repairs = breaks.flatMap((bead) => {
    const from = time(bead.created);
    const to = time(bead.closed);
    return from === null || to === null ? [] : [(to - from) / 36e5];
  });
  return {
    all: measure(landed),
    weeks,
    models,
    risk: ["risk:std", "risk:high"].map((label) => ({
      label,
      ...measure(landed.filter((bead) => bead.labels.includes(label))),
    })),
    backlog: {
      open: open.length,
      ready: open.filter((bead) => bead.state === "ready").length,
      outsideEpics: open.filter((bead) => bead.epic === null).length,
      medianAgeDays: median(ages),
    },
    mainBreaks: {
      times: breaks.length,
      last: latest(breaks.map((bead) => bead.created)),
      medianHoursToFix: median(repairs),
    },
  };
}

function recordsOf(all: Bead[], epics: Epic[], issues: Map<string, Issue>) {
  const records: { id: string; note: string }[] = [];
  const add = (id: string, note: string) => records.push({ id, note });
  for (const epic of epics) {
    if (epic.state === "allclosed") add(epic.id, "Every bead is closed, the epic is open");
  }
  for (const bead of all) {
    const issue = issues.get(bead.id);
    const stages = bead.labels.filter((label) => label.startsWith("stage:"));
    if (bead.quiet) add(bead.id, "Claimed, nothing recorded for over a day");
    if (bead.state === "flight" && stages.length !== 1) {
      add(bead.id, stages.length ? "More than one stage label" : "In progress with no stage label");
    }
    if (stages.length && issue?.status === "open") add(bead.id, `Open, but labelled ${stages[0]}`);
    for (const id of bead.waitsOn) {
      if (issue?.status !== "closed" && !issues.has(id)) add(bead.id, `Waits on ${id}, not found`);
    }
    if (bead.state !== "landed" || !bead.metadata["land.sha"]) continue;
    if (!bead.builders.length) add(bead.id, "Landed with no builder recorded");
    const [builder, ...others] = new Set(bead.builders.map(vendorOf));
    const reviewers = new Set(bead.reviewers.map(vendorOf));
    if (builder && !others.length && reviewers.size === 1 && reviewers.has(builder)) {
      add(bead.id, "Builder and reviewer are the same vendor");
    }
  }
  return records;
}

/** The numbers without the bead text, for an agent to report from. */
export function report(model: Model) {
  const name = (id: string) => {
    const bead = model.beads[id];
    return bead
      ? {
          id,
          title: bead.title,
          epic: bead.epic,
          stage: bead.stage,
          lastEvent: bead.lastEvent,
          quiet: bead.quiet,
          holdsBeads: bead.holds.length,
          holdsEpics: bead.holdsEpics,
        }
      : { id };
  };
  return {
    readAt: model.readAt,
    mainBroken: model.mainBroken.map(name),
    needsYou: model.needsYou.map(name),
    inFlight: model.flight.map(name),
    openEpics: model.epics
      .filter((epic) => epic.state !== "closed")
      .map(({ id, code, title, state, counts, lastEvent, heldBy }) => ({
        id,
        code,
        title,
        state,
        counts,
        lastEvent,
        heldBy,
      })),
    ...model.insights,
    recordsToCleanUp: model.records,
  };
}
