// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type Card, resolvePointer, type ViewSnapshot } from "@spi-code/contracts";
import {
  buildModel,
  envelopeOf,
  type Facts,
  type Model,
  projectTemplateMerges,
  SWEEP_MS,
  TEMPLATE_REPO,
} from "@spi-code/core";
import type { JsonValue, TurnRequest } from "@spi-code/threads";
import { z } from "zod";
import { phaseEvidence } from "../cards/phase-evidence.js";
import type { CardStore } from "../cards/store.js";
import { scopeIds } from "../inspect/refs.js";
import { cutReading } from "../threads/context/chip.js";
import { type PlaceRead, type ReadingList, readPlace } from "../threads/context/places.js";
import { redactSpiText, redactSpiValue, type SpiRedactor } from "../threads/context/redaction.js";
import {
  paneReading,
  ruleReading,
  securityAt,
  securityState,
  unreadLists,
} from "../threads/context/security.js";
import {
  areaEnvelopes,
  governedBy,
  type LatestSweep,
  NOT_READ,
  type ReadState,
  readState,
  readStateAt,
  type SavedSweep,
  sourcesAt,
  withGaps,
  withRecords,
} from "../threads/context/sweep.js";
import {
  flattenUpstreamWords,
  isUpstreamFit,
  RADAR_TOOL,
  UPSTREAM_ROW_KIND,
} from "../threads/context/upstream.js";
import {
  buildGatedTool,
  checkStubTier,
  type GatedTool,
  type TierCheck,
  ToolRefusedError,
} from "./registry.js";
import { APPENDIX_A_TOOLS, type ToolMetadata } from "./tool-names.js";

export const SPI_RESULT_BYTE_BUDGET = 12_000;

type Fields = Record<string, unknown>;
type Answer =
  | { readonly found: false; readonly reason: string; readonly ids?: readonly string[] }
  | {
      readonly place: string;
      /** A JSON pointer into the saved sweep that spi_evidence can take. */
      readonly at?: string;
      readonly nextSync?: string | undefined;
      readonly notRead?: readonly string[];
      readonly state: ReadState;
      readonly value: Fields;
      /** Top-level lists that give up whole items, in order, to fit the result budget. */
      readonly lists?: readonly string[];
      /** Shown even when not read, as evidence names what was and was not read. */
      readonly always?: boolean;
      /** Refused rather than sent when its lists are cut and it is still over budget. */
      readonly bounded?: boolean;
      readonly readingLists?: readonly ReadingList[];
    };

interface SpiRead<A> {
  readonly metadata: ToolMetadata;
  readonly description: string;
  readonly args: z.ZodType<A>;
  read(
    sweep: SavedSweep,
    args: A,
    cards: readonly EndedCard[],
    scope: string,
  ): Answer | Promise<Answer>;
}
const define = <A>(read: SpiRead<A>) => read as unknown as SpiRead<Fields>;

const metadata = (name: string): ToolMetadata =>
  APPENDIX_A_TOOLS.find((entry) => entry.name === name) ?? { name, tier: "Read", milestone: "M3" };

const reading = (view: ViewSnapshot, match: (anchor: Fields) => boolean) =>
  view.readings.find(({ anchor }) => match(anchor))?.content ?? NOT_READ;

function placeAnswer(found: PlaceRead): Exclude<Answer, { found: false }> {
  const { reading, fit, kind, ...rest } = found;
  const value = { ...(kind === undefined ? {} : { kind }), reading };
  return fit && isUpstreamFit(found)
    ? { ...rest, value, bounded: true, readingLists: fit.lists }
    : { ...rest, value };
}

const place = (id: string) => ({
  read: ({ view }: SavedSweep): Answer => {
    const found = readPlace(view, id);
    if (!found) return { found: false, reason: `The saved sweep has no place ${id}.` };
    return placeAnswer(found);
  },
});

/** A list the sweep did not read is said so, never shown as empty. */
const listed = (list: {
  read?: boolean | undefined;
  count: number | null;
  partial: boolean;
  rows: unknown[];
}) =>
  list.read === true && list.count !== null
    ? { count: list.count, partial: list.partial, rows: list.rows }
    : NOT_READ;

const none = z.strictObject({});

type TemplatePullRequestState =
  | "merged"
  | "verified"
  | "ready"
  | "needs review"
  | "held"
  | "running"
  | "not read";

function templatePullRequestState(
  eligible: boolean,
  read: unknown,
  bindingHolds: readonly { readonly unread: boolean }[],
  evidence: unknown,
): TemplatePullRequestState {
  if (read === NOT_READ || evidence === NOT_READ || bindingHolds.some(({ unread }) => unread))
    return "not read";
  if (eligible) return "ready";
  if (
    evidence !== null &&
    typeof evidence === "object" &&
    !Array.isArray(evidence) &&
    "reviewDecision" in evidence &&
    (evidence.reviewDecision === "REVIEW_REQUIRED" ||
      evidence.reviewDecision === "CHANGES_REQUESTED")
  )
    return "needs review";
  if (
    evidence !== null &&
    typeof evidence === "object" &&
    !Array.isArray(evidence) &&
    (("requiredChecks" in evidence &&
      Array.isArray(evidence.requiredChecks) &&
      evidence.requiredChecks.some(
        (check) =>
          check !== null &&
          typeof check === "object" &&
          "state" in check &&
          check.state === "pending",
      )) ||
      ("coreHeldGates" in evidence &&
        Array.isArray(evidence.coreHeldGates) &&
        evidence.coreHeldGates.some(
          (gate) => typeof gate === "string" && gate.startsWith("checks running"),
        )) ||
      ("queueEntry" in evidence &&
        evidence.queueEntry !== NOT_READ &&
        evidence.queueEntry !== null))
  )
    return "running";
  return "held";
}

function templatePullRequestPriority(state: TemplatePullRequestState): number {
  return {
    ready: 0,
    held: 1,
    running: 2,
    "not read": 3,
    "needs review": 4,
    merged: 5,
    verified: 6,
  }[state];
}

function templatePullRequestCountKey(state: TemplatePullRequestState) {
  switch (state) {
    case "needs review":
      return "needsReview";
    case "not read":
      return "notRead";
    default:
      return state;
  }
}

/** A card, with when its send ended: that stands in for a merge time GitHub did not give. */
export type EndedCard = Card & { readonly endedAt?: number };

export function endedCards(
  cards: Pick<CardStore, "listCards" | "listIntents"> | undefined,
): EndedCard[] {
  const ended = new Map(
    cards?.listIntents().map(({ card, intent }) => [card.id, intent.receipt?.sendEndedAt]),
  );
  return (cards?.listCards() ?? []).map((card) => {
    const endedAt = ended.get(card.id);
    return endedAt === undefined ? card : { ...card, endedAt };
  });
}

/** The template commit GitHub was read to be rolling out; undefined unless this sweep proved it. */
function targetRead(sweep: SavedSweep, model: Model): string | undefined {
  const source = sweep.actionEvidence;
  const evidence = phaseEvidence(sweep);
  if (!source || !evidence) return;
  if (model.rollout) return evidence.targetRead ? model.rollout.target.sha : undefined;
  // With nothing rolling out there is no rollout to prove, only the template read itself.
  const { facts, reads } = source;
  const { currentReadAt, read } = evidence.schedule;
  const own = (reads.github ?? []).filter(
    (record) => record.source === "github" && record.object === TEMPLATE_REPO,
  );
  const fresh =
    facts.github.error === undefined &&
    facts.template.error === undefined &&
    own.every((record) => !record.inferred && record.retainedFrom === undefined) &&
    envelopeOf(own, { now: +evidence.now, intervalMs: SWEEP_MS }).state === "fresh" &&
    (currentReadAt === undefined || read?.templateMain === model.template.head?.sha);
  return fresh ? model.template.target?.sha : undefined;
}

/** The applied merge of a fork's pull request on the target that GitHub's past pull requests do not show yet. */
function unseenMerge(
  cards: readonly EndedCard[],
  facts: Facts,
  repo: string,
  target: string | undefined,
  rows: readonly { number: number; templateCommit?: string | undefined; headSha: string }[],
): EndedCard | undefined {
  if (target === undefined) return;
  // The one-minute rollout read leaves this list alone, so only its own record dates it.
  const past = facts.github.data?.lists?.[repo]?.pastPrs.read;
  const readAt =
    past &&
    past.failure === undefined &&
    past.retainedFrom === undefined &&
    past.completeness.kind === "complete"
      ? Date.parse(past.observedAt)
      : Number.NaN;
  const open = rows.filter(({ templateCommit }) => templateCommit === target);
  const unseen = cards.filter((card) => {
    const bound = (name: string, value: string) =>
      card.bindings.some((binding) => binding.name === name && binding.value === value);
    if (
      card.tool !== "merge_pr" ||
      card.state !== "applied" ||
      card.outcome?.mergeSha === undefined ||
      card.target.repo.toLowerCase() !== repo.toLowerCase() ||
      !bound("templateCommit", target) ||
      (open.length > 0 && !open.some((row) => mergedBy(card, row)))
    )
      return false;
    const mergedAt = card.outcome.mergedAt ? Date.parse(card.outcome.mergedAt) : card.endedAt;
    return !(mergedAt !== undefined && readAt >= mergedAt);
  });
  return unseen.at(-1);
}

const mergedBy = (card: Card, row: { number: number; headSha: string }) =>
  card.args !== null &&
  typeof card.args === "object" &&
  !Array.isArray(card.args) &&
  card.args.number === row.number &&
  (row.headSha === NOT_READ ||
    card.bindings.some(({ name, value }) => name === "headSha" && value === row.headSha));

/** A fork's one state, by where the Template tab puts it; undefined leaves it to its pull request. */
function forkState(
  model: Model,
  repo: string,
  target: string | undefined,
  listRead: boolean,
): TemplatePullRequestState | undefined {
  if (target === undefined) return "not read";
  if (!model.rollout) {
    const row = model.template.rows.find((entry) => entry.repo === repo);
    return row?.pr ? undefined : row?.behind === 0 ? "verified" : "not read";
  }
  const fork = model.rollout.forks.find((entry) => entry.repo === repo);
  if (!fork || fork.unread) return "not read";
  switch (fork.stage) {
    case "Stopped":
      return "held";
    case "Verify":
      return "merged";
    case "Current":
      return "verified";
    case "Deliver":
      return listRead ? "held" : "not read";
    case "Not read":
      return "not read";
    default:
      return undefined;
  }
}

const READS: readonly SpiRead<Fields>[] = [
  define({
    metadata: metadata("spi_brief"),
    description:
      "Today: the briefing's headline, verdict, decisions and Today lines with their members.",
    args: none,
    read: ({ view }) => ({
      place: "Today",
      at: "/briefing/today",
      state: readStateAt(view, "/briefing/today") ?? readState([]),
      value: {
        headline: view.briefing.headline,
        summary: view.briefing.summary,
        verdict: view.briefing.verdict,
        decisions: view.briefing.decisions,
        lines:
          view.briefing.lines?.map(({ members, ...line }) => ({
            ...line,
            members: members.map(({ id, fork, station, cause, evidence }) => ({
              id,
              fork,
              ...(station === undefined ? {} : { station }),
              cause,
              notRead: evidence.notRead,
            })),
          })) ?? NOT_READ,
      },
      lists: ["lines"],
    }),
  }),
  define({
    metadata: metadata("spi_line"),
    description:
      "One service's home: its reading, stations, release, open pull requests and issues.",
    args: z.strictObject({ service: z.string().min(1) }),
    read: ({ view }, { service }) => {
      const found = readPlace(view, `service:${service}`);
      const entry = view.services?.find((row) => row.service === service);
      if (!found || !entry) {
        return { found: false, reason: `The saved sweep has no service ${service}.` };
      }
      const { reading: content, ...rest } = found;
      return {
        ...rest,
        value: {
          reading: content,
          home: entry.home ?? NOT_READ,
          stations: view.stations.find((row) => row.service === service)?.stations ?? NOT_READ,
          releases: entry.releases,
          pulls: entry.work ? listed(entry.work.pulls) : NOT_READ,
          issues: entry.work ? listed(entry.work.issues) : NOT_READ,
        },
        lists: ["pulls.rows", "issues.rows"],
      };
    },
  }),
  define({
    metadata: metadata(RADAR_TOOL),
    description:
      "Upstream: Open upstream, Queued and Synced by fork, with changes shared across forks and what was not read. Rows that do not fit are counted in leftOut.",
    args: none,
    ...place("place:upstream"),
  }),
  define({
    metadata: metadata("spi_template"),
    description:
      "Template: every fork counted once, open template PRs in action order, merge order, and what holds each merge. Held includes stopped. Verified is not green: CI on main may not have run. Use service for one fork's merge evidence if cut.",
    args: z.strictObject({ service: z.string().min(1).optional() }),
    read: (sweep, { service }, cards) => {
      const { view, actionEvidence } = sweep;
      const found = readPlace(view, "place:engineering-system");
      if (!found) return { found: false, reason: "The saved sweep has no Template place." };
      const answer = placeAnswer(found);
      const model = actionEvidence
        ? buildModel(
            actionEvidence.facts,
            actionEvidence.context.clock.now(),
            { reads: actionEvidence.modelReads ?? actionEvidence.reads },
            actionEvidence.context,
          )
        : undefined;
      const merges =
        actionEvidence && model
          ? projectTemplateMerges(
              actionEvidence.facts,
              actionEvidence.context,
              actionEvidence.reads,
              actionEvidence.context.clock.now().getTime(),
              model,
            )
          : undefined;
      const fork =
        service === undefined
          ? undefined
          : actionEvidence?.context.fleet.forks.find(
              ({ id, repo }) => service === id || service.toLowerCase() === repo.toLowerCase(),
            );
      if (service !== undefined && actionEvidence && !fork) {
        return { found: false, reason: `The saved sweep has no service ${service}.` };
      }
      const target = model && targetRead(sweep, model);
      const forks = new Map(
        actionEvidence && model
          ? actionEvidence.context.fleet.forks
              .filter(({ repo }) => fork === undefined || repo === fork.repo)
              .map(({ repo }) => {
                const open = (merges?.pullRequests ?? [])
                  .filter((row) => row.repo === repo && row.read !== NOT_READ)
                  .map(({ number, templateCommit, evidence: { headSha } }) => ({
                    number,
                    templateCommit,
                    headSha,
                  }));
                const card = unseenMerge(cards, actionEvidence.facts, repo, target, open);
                const listRead = !merges?.forksNotRead.includes(repo);
                return [
                  repo,
                  { card, state: card ? undefined : forkState(model, repo, target, listRead) },
                ] as const;
              })
          : [],
      );
      const projected = merges?.pullRequests
        .filter((row) => forks.has(row.repo))
        .map(({ held: _held, bindingHolds, rolloutHolds: _rolloutHolds, ...row }) => {
          const { card, state } = forks.get(row.repo) ?? {};
          const applied =
            card && mergedBy(card, { number: row.number, headSha: row.evidence.headSha })
              ? card
              : undefined;
          const evidence = row.read === NOT_READ ? NOT_READ : row.evidence;
          return {
            ...row,
            evidence,
            state: applied
              ? "merged"
              : (state ?? templatePullRequestState(row.eligible, row.read, bindingHolds, evidence)),
            ...(applied
              ? {
                  eligible: false,
                  heldReason: "merged by an applied card",
                  mergeCommit: applied.outcome?.mergeSha,
                  mergedByCard: applied.id,
                  ...(applied.outcome?.mergedAt ? { mergedAt: applied.outcome.mergedAt } : {}),
                }
              : {}),
          };
        })
        .sort(
          (left, right) =>
            templatePullRequestPriority(left.state) - templatePullRequestPriority(right.state),
        );
      const counts = actionEvidence
        ? [...forks].reduce(
            (all, [repo, { card, state }]) => {
              const own = projected?.find((row) => row.repo === repo)?.state;
              all[templatePullRequestCountKey(card ? "merged" : (state ?? own ?? "not read"))]++;
              return all;
            },
            {
              merged: 0,
              verified: 0,
              ready: 0,
              needsReview: 0,
              held: 0,
              running: 0,
              notRead: 0,
            },
          )
        : NOT_READ;
      const unread = merges?.forksNotRead.filter(
        (repo) => fork === undefined || repo === fork.repo,
      );
      const ordering = model?.rollout?.ordering;
      const rows = projected?.map((row) => {
        const after = ordering?.find(({ service }) => service === row.service)?.after;
        return after?.length ? { ...row, mergeAfter: after } : row;
      });
      return {
        ...answer,
        always: true,
        value: {
          ...answer.value,
          ...(answer.state.read === NOT_READ ? { reading: NOT_READ } : {}),
          templatePullRequests: rows ?? NOT_READ,
          templatePullRequestCounts: counts,
          ...(ordering?.length ? { templateMergeOrder: ordering } : {}),
          ...(unread?.length ? { templatePrsNotRead: unread } : {}),
        },
        lists: ["templatePullRequests"],
      };
    },
  }),
  define({
    metadata: metadata("spi_stack"),
    description: "Environment: the stack's state, who holds it, its facts and lanes.",
    args: none,
    read: ({ view }) => {
      const { borrows: _b, activity: _a, ...rest } = view.briefing.environment;
      return {
        place: "Environment",
        at: "/briefing/environment",
        state: readState(areaEnvelopes(view, ["lifecycle"])),
        value: { reading: reading(view, (entry) => entry.kind === "environment"), ...rest },
        lists: ["lanes"],
      };
    },
  }),
  define({
    metadata: metadata("spi_release_notes"),
    description: "Releases: release lines, today's release state, what is forming, by month.",
    args: z.strictObject({
      month: z
        .string()
        .regex(/^\d{4}-\d{2}$/)
        .optional(),
    }),
    read: ({ view }, { month }) => {
      const found = readPlace(view, "place:releases");
      if (!found) return { found: false, reason: "The saved sweep has no Releases place." };
      const { reading: _reading, ...head } = found;
      return {
        ...head,
        value: {
          lines: view.releases.lines,
          today: view.releases.today ?? NOT_READ,
          forming: view.releases.forming ?? NOT_READ,
          month: reading(
            view,
            (anchor) => anchor.kind === "release-month" && (!month || anchor.month === month),
          ),
        },
      };
    },
  }),
  define({
    metadata: metadata("spi_security"),
    description:
      "Security: open alerts by lane (shipped SPI code, shipped upstream code, tests and tooling), each rule or package with its forks, fix and age, and the lists not read. With rule (a rule's key), that rule's facts and where it sits by repository and file.",
    args: z.strictObject({ rule: z.string().min(1).optional() }),
    read: ({ view }, { rule }) => {
      const state = securityState(view);
      const notRead = unreadLists(view.security);
      const lists = notRead.length > 0 ? { listsNotRead: notRead } : {};
      const found =
        rule === undefined
          ? { title: "Security", at: undefined, reading: paneReading(view.security, true) }
          : ruleReading(view, rule);
      const at = securityAt(view, found.at);
      return {
        place: found.title,
        ...(at === undefined ? {} : { at }),
        state,
        value: {
          ...lists,
          ...(typeof found.reading === "string" ? { reading: found.reading } : found.reading),
        },
        lists: rule === undefined ? ["rules"] : ["facts", "where", "advisories"],
        always: true,
        bounded: true,
      };
    },
  }),
  define({
    metadata: metadata("spi_inspect"),
    description:
      "One item by id: cause, effect, next step, evidence and what was not read. Takes an id another SPI tool gave, a GitHub pull request or run URL, or one of these forms: pr:<owner>/<repo>#<number>, run:<number>, station:<fork>:<upstream|sync|cascade|main|release|lane>, upstream:<open|queued|synced>:<fork> for a fork with a row there, mr:<project>!<iid>, issue:<owner>/<repo>:<number>, release:<yyyy-mm>. An id it does not find is answered with ids it can find.",
    args: z.strictObject({ id: z.string().min(1) }),
    read: async (sweep, { id }, _cards, scope) => {
      const row = readPlace(sweep.view, id);
      if (row?.kind === UPSTREAM_ROW_KIND) return placeAnswer(row);
      const answer = await sweep.inspect(id);
      if (!answer) {
        const ids = await validIds(sweep, scope);
        return {
          found: false,
          reason: `Nothing in the saved sweep has the id ${id}.`,
          ...(ids.length ? { ids } : {}),
        };
      }
      return {
        place: `Item (${answer.kind})`,
        state: withGaps(readState(answer.result.areas ?? []), answer.result.notRead),
        value: { item: answer.result },
      };
    },
  }),
  define({
    metadata: metadata("spi_evidence"),
    description:
      "The sources behind one value, by the JSON pointer another SPI tool gave as at: its areas, their states and the reads behind them.",
    args: z.strictObject({ path: z.string() }),
    read: ({ view, reads }, { path }) => {
      if (!resolvePointer(view, path).found) {
        return { found: false, reason: `The saved sweep has no value at ${path}.` };
      }
      const sources = sourcesAt(view, path);
      const state = readStateAt(view, path);
      const own = sources.length === 1 ? sources[0] : undefined;
      if (!state) {
        return {
          found: false,
          reason: `No source is recorded for the value at ${path}, so its read is not known.`,
        };
      }
      const readers = sources.flatMap(({ envelope }) => (envelope ? [envelope.source] : []));
      const collectors = [...new Set([...sources.flatMap((source) => source.areas), ...readers])];
      const records = (name: string) =>
        (reads as Record<string, SavedSweep["reads"]["fleet"]>)[name];
      return {
        place: "Evidence",
        at: path,
        state: readers.reduce(governedBy, state),
        always: true,
        value: {
          recordedAt: own ? own.path : `${sources.length} values below ${path}`,
          ...(own?.attributed ? { attributed: own.attributed } : {}),
          collectors: collectors.map((name) => ({
            collector: name,
            state: state.areas.find(({ area }) => area === name)?.state ?? "unread",
            reads: state.notRead.includes(name) ? NOT_READ : (records(name)?.length ?? NOT_READ),
          })),
          reads: collectors.flatMap((name) =>
            (records(name) ?? []).map((record) => ({ collector: name, ...record })),
          ),
        },
        lists: ["reads"],
      };
    },
  }),
];

const IDS_LISTED = 24;

/** The first ids of the thread's scope that this tool answers. */
async function validIds(sweep: SavedSweep, scope: string): Promise<string[]> {
  const ids: string[] = [];
  for (const id of scopeIds(sweep.view, scope)) {
    if (ids.length === IDS_LISTED) break;
    if (readPlace(sweep.view, id)?.kind === UPSTREAM_ROW_KIND || (await sweep.inspect(id)))
      ids.push(id);
  }
  return ids;
}

/** Whole items only: each named list (`key` or `key.list`) keeps what fits, in order, and says what it left out. */
function fit(value: Fields, lists: readonly string[]): Fields {
  const result: Fields = { ...value };
  const slots = lists.flatMap((path) => {
    const [head = "", name] = path.split(".");
    if (name !== undefined) {
      const parent = value[head];
      if (parent === null || typeof parent !== "object" || Array.isArray(parent)) return [];
      result[head] = { ...parent };
    }
    const parent = (name === undefined ? result : result[head]) as Fields;
    const key = name ?? head;
    const items = parent[key];
    if (!Array.isArray(items)) return [];
    parent[key] = [];
    return [{ path, parent, key, items }];
  });
  const room = Object.fromEntries(slots.map(({ path, items }) => [path, items.length]));
  let used = Buffer.byteLength(JSON.stringify({ ...result, leftOut: room }));
  const leftOut: Record<string, number> = {};
  for (const { path, parent, key, items } of slots) {
    const kept: unknown[] = [];
    for (const item of items) {
      const cost = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (used + cost > SPI_RESULT_BYTE_BUDGET) break;
      kept.push(item);
      used += cost;
    }
    parent[key] = kept;
    if (kept.length < items.length) leftOut[path] = items.length - kept.length;
  }
  return Object.keys(leftOut).length ? { ...result, leftOut } : result;
}

const WITHHELD = "SPI tool output withheld.";

function resultJson(
  value: Fields,
  lists: readonly string[],
  journal: SpiRedactor,
  bounded = false,
  readingLists?: readonly ReadingList[],
): string {
  let text: string;
  try {
    const redacted = redactSpiValue(value, journal);
    const safe = readingLists ? flattenUpstreamWords(redacted, journal) : redacted;
    if (safe === null || typeof safe !== "object" || Array.isArray(safe)) {
      throw new Error(WITHHELD);
    }
    text = JSON.stringify(lists.length ? fit(safe as Fields, lists) : safe);
    if (readingLists && Buffer.byteLength(text) > SPI_RESULT_BYTE_BUDGET) {
      const fields = safe as { readonly [key: string]: JsonValue };
      const fitted = cutReading(
        fields.reading,
        SPI_RESULT_BYTE_BUDGET,
        readingLists,
        (reading) => ({ ...fields, reading }),
      );
      if (fitted) text = JSON.stringify(fitted);
    }
  } catch {
    throw new Error(WITHHELD);
  }
  if (bounded && Buffer.byteLength(text) > SPI_RESULT_BYTE_BUDGET)
    throw new Error(
      `SPI tool output is over ${SPI_RESULT_BYTE_BUDGET} UTF-8 bytes even with its lists cut.`,
    );
  return text;
}

async function answerFor(
  sweep: SavedSweep | undefined,
  answer: (sweep: SavedSweep) => Answer | Promise<Answer>,
  journal: SpiRedactor,
): Promise<string> {
  const render = (value: Fields) => resultJson(value, [], journal);
  if (!sweep) return render({ read: NOT_READ, reason: "No sweep has been saved." });
  const found = await answer(sweep);
  if ("found" in found) return render({ sweptAt: sweep.view.sweptAt, ...found });
  const {
    place: name,
    at,
    nextSync,
    notRead,
    state,
    value,
    lists,
    always,
    bounded,
    readingLists,
  } = found;
  const missing = readingLists ? (notRead ?? []) : state.notRead;
  const head = {
    place: name,
    sweptAt: sweep.view.sweptAt,
    ...(nextSync === undefined ? {} : { nextSync }),
    ...(at === undefined ? {} : { at }),
    read: state.read,
    areas: withRecords(state.areas, sweep.reads),
    ...(missing.length ? { notRead: missing } : {}),
    ...(state.failed.length ? { failed: state.failed } : {}),
  };
  return state.read === NOT_READ && !always
    ? resultJson(head, [], journal, bounded, readingLists)
    : resultJson({ ...head, ...value }, lists ?? [], journal, bounded, readingLists);
}

/** The SDK forwards thrown messages to the model. */
function redacted(error: unknown, journal: SpiRedactor): Error {
  try {
    const message = redactSpiText(error instanceof Error ? error.message : String(error), journal);
    return error instanceof ToolRefusedError ? new ToolRefusedError(message) : new Error(message);
  } catch {
    return new Error(WITHHELD);
  }
}

/** The SPI read tools over the latest saved sweep, with journal redaction on results and errors. */
export function spiReadTools(
  latest: LatestSweep,
  journal: SpiRedactor,
  check: TierCheck = checkStubTier,
  cardStore: () => readonly EndedCard[] = () => [],
  scope = "program",
): GatedTool[] {
  return READS.map(({ metadata: meta, description, args, read }) => {
    const gated = buildGatedTool(
      meta,
      args,
      check,
      (parsed) => answerFor(latest(), (sweep) => read(sweep, parsed, cardStore(), scope), journal),
      description,
    );
    const { handler } = gated.tool;
    return {
      ...gated,
      tool: {
        ...gated.tool,
        async handler(args, invocation) {
          try {
            return await handler(args, invocation);
          } catch (error) {
            throw redacted(error, journal);
          }
        },
      },
    };
  });
}

export const offeredTools = (tools: readonly GatedTool[]) =>
  tools.map(({ name, tier, tool }) => ({ name, tier, description: tool.description ?? name }));

type TurnThread = TurnRequest["thread"];
export interface TurnToolOffer {
  readonly description: ReturnType<typeof offeredTools>[number];
  bind(request: TurnRequest): GatedTool;
}

export interface ChangeOffer extends TurnToolOffer {
  readonly description: TurnToolOffer["description"] & { tier: "Change" | "Consequential" };
}

export function spiToolProvider(
  tools: readonly GatedTool[] | ((scope?: string) => readonly GatedTool[]),
  changes?: (thread: TurnThread) => readonly TurnToolOffer[],
) {
  const choices = new WeakMap<TurnThread, readonly TurnToolOffer[]>();
  const offered = (thread: TurnThread) => {
    const existing = choices.get(thread);
    if (existing) return existing;
    const selected = changes?.(thread) ?? [];
    choices.set(thread, selected);
    return selected;
  };
  const at = typeof tools === "function" ? tools : () => tools;
  const descriptions = offeredTools(at());
  return {
    describe(thread: TurnThread, host?: true) {
      return [
        ...descriptions,
        ...offered(thread)
          .map(({ description }) => description)
          .filter(({ tier }) => !host || tier === "Read"),
      ];
    },
    offer(request?: TurnRequest) {
      const definitions = at(request?.thread.scope).map(({ tool }) => tool);
      if (!request) return definitions;
      const extra = offered(request.thread)
        .filter(({ description }) => !request.host || description.tier === "Read")
        .map(({ description, bind }) => {
          const { name, tier, tool } = bind(request);
          if (name !== description.name || tool.name !== name || tier !== description.tier) {
            const kind = description.tier === "Read" ? "turn" : "card";
            throw new Error(`The ${kind} tool does not match its offer.`);
          }
          return { ...tool, description: description.description };
        });
      return [...definitions, ...extra];
    },
  };
}
