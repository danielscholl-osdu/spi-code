// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Card } from "./cards.js";
import { sameRequest, shortSha } from "./job-words.js";
import {
  type CheckCounts,
  type CheckRead,
  checkCounts,
  checkCountWords,
  type RequestChecks,
} from "./jobs.js";
import type { ThreadMessageSchema, ThreadWireEvent } from "./threads.js";

type Wire = ReturnType<(typeof ThreadMessageSchema)["parse"]>;
type Payload<T extends Wire["type"]> = Extract<Wire, { type: T }>["payload"];
type Definition = Payload<"threads.result">["threads"][number]["thread"];
type Landing = NonNullable<Definition["landsIn"]>;
type Changes = Payload<"thread.changes.result">["changes"] | { state: "reading" };
type Publication = Payload<"thread.publication.result">["publication"] | { state: "reading" };
type Pushed = Extract<ThreadWireEvent, { type: "thread.pushed" }>;

export type StationTone = "upstream" | "fork" | "work" | "ok" | "error" | "warn" | "off";
export type StationIcon =
  | "upstream"
  | "github"
  | "gitlab"
  | "branch"
  | "pull"
  | "push"
  | "alert"
  | "layers"
  | "ok"
  | "question"
  | "folder";
export type StationAction = "open-upstream" | "check-again" | "readiness";

/** One place in full, as the rail's first line opens to it. */
export interface RailPlace {
  id: string;
  label: string;
  value: string;
  url?: string;
  sub?: string;
}

/** What the forge last said of the request's checks, on one line, with a row for each failed one. */
export interface ChecksLine {
  tone: "work" | "ok" | "error" | "warn" | "quiet";
  mark?: "spin" | "passed" | "failed" | "unread" | "waiting";
  lead: string;
  rest?: string;
  failed: readonly { name: string; url: string }[];
  /** How many failed checks have no row, and the forge's page that lists them. */
  more?: { count: number; url: string };
}

/** One line of a thread's rail: a place its work comes from or goes to. */
export interface RailLine {
  id: string;
  icon: StationIcon;
  tone: StationTone;
  value: string;
  /** The second place on the first line, which this one leads to. */
  to?: string;
  url?: string;
  /** The value is no fact read: nothing is there yet, or it was not read. */
  dim?: true;
  /** What follows the value: a base, the push state, the request's state. */
  note?: string;
  /** What does not fit the line and must be said. */
  detail?: string;
  /** Where Copilot is, or where the operator is waited for. */
  mark?: { words: string; tone: "work" | "warning"; spin?: true };
  changes?: ChangeCounts;
  actions?: readonly StationAction[];
  checks?: ChecksLine;
  /** The places the line opens to. */
  opens?: readonly RailPlace[];
}

export type OwnerSide = "fork" | "upstream";

/** What a thread's journal says of its branch, its requests and its writes. */
export interface ThreadJourney {
  push?: Pushed;
  opened?: Pushed;
  discarded?: { branch: string; at: number };
  /** Why the code could not be copied, until a later turn copies it. */
  notCopied?: string;
  writes: readonly Card[];
}

export function threadJourney(events: readonly ThreadWireEvent[]): ThreadJourney {
  const journey: ThreadJourney & { writes: Card[] } = { writes: [] };
  for (const event of events) {
    switch (event.type) {
      case "thread.landed":
        delete journey.discarded;
        if (event.landsIn.target !== "asking") delete journey.notCopied;
        delete journey.push;
        delete journey.opened;
        break;
      case "thread.pushed":
        journey.push = event;
        if (event.opened) journey.opened = event;
        break;
      case "thread.discarded":
        journey.discarded = { branch: event.branch, at: event.at };
        delete journey.push;
        delete journey.opened;
        break;
      case "workspace.finished":
        if (event.failure) journey.notCopied = event.failure;
        else delete journey.notCopied;
        break;
      case "card.raised":
      case "card.state": {
        const at = journey.writes.findIndex(({ id }) => id === event.card.id);
        if (at < 0) journey.writes.push(event.card);
        else journey.writes[at] = event.card;
        break;
      }
      default:
        break;
    }
  }
  return journey;
}

export interface PlaceFacts {
  scope: "service" | "template" | "environment" | "program";
  thread: Pick<Definition, "landsIn" | "request" | "pushedHead">;
  journey: ThreadJourney;
  changes?: Changes | undefined;
  publication?: Publication | undefined;
  /** The thread's GitHub repository, once a sweep or the host named it. */
  fork?: { repository: string; url: string } | undefined;
  /** The fork's upstream project; `behind` and `at` only when the sweep read its lag. */
  upstream?: { project: string; url: string; behind?: number; at?: string } | undefined;
  /** What the newest sweep's rows say of the thread's request. */
  requestState?: "draft" | "open" | "finished" | undefined;
  /** When the sweep that read `requestState` read it. */
  requestSweptAt?: string | undefined;
  /** How and when the sweep says the request finished. */
  finished?: { as: "merged" | "closed"; at?: string | undefined } | undefined;
  /** What the forge itself said of the request's checks. */
  requestRead?: RequestRead | undefined;
  /** What the turn is doing, or that it waits for the operator; absent when none runs. */
  live?: "reading" | "editing" | "waiting" | undefined;
  /** An operator's clock time. */
  clock(at: string | number): string;
}

/** What the window holds of a thread's own request, read from its forge. */
export interface RequestRead {
  /** null when the thread has none; absent when no read has said. */
  request?: RequestChecks["request"];
  /** The newest head the forge gave, and when it last gave it, with the request's state and base. */
  head?: string;
  headAt?: number;
  /** The last complete read of that head's checks. */
  read?: Extract<CheckRead, { state: "read" }>;
  /** Why the newest read gave no checks; absent when it gave them. */
  unread?: { at: number; reason: string };
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
export const filesWords = (count: number) => plural(count, "file");
/** "origin/main" from a landing's stored ref, or the branch alone. */
const shortRef = (ref: string) => ref.replace(/^refs\/(?:remotes|heads)\//u, "");
const baseName = (ref: string) => shortRef(ref).replace(/^(?:origin|upstream)\//u, "");

type Branched = Exclude<Landing, { target: "asking" }>;
export const branchOf = (landing: Landing | undefined): Branched | undefined =>
  landing && landing.target !== "asking" ? landing : undefined;
const goesUpstream = (landing: Branched) =>
  landing.target === "upstream" || (landing.target === "request" && landing.forge === "gitlab");
/** The branch a change merges into; undefined while only the host's own ref for it is known. */
export function landingBase(
  landing: Branched,
  publication: PlaceFacts["publication"],
): string | undefined {
  const read =
    publication?.state === "ready" || publication?.state === "unavailable"
      ? publication.base
      : undefined;
  return read ?? (landing.baseRef.startsWith("refs/spi/") ? undefined : baseName(landing.baseRef));
}
/** Whose code a branch may change: what lands in a fork, or what lands upstream. */
export const landingSide = (landing: Landing | undefined): OwnerSide | undefined => {
  const branch = branchOf(landing);
  return branch && (goesUpstream(branch) ? "upstream" : "fork");
};

const requestName = (request: { forge: "github" | "gitlab"; requestNumber: number }) =>
  request.forge === "github" ? `PR #${request.requestNumber}` : `MR !${request.requestNumber}`;

export { requestName as threadRequestName };

export interface ChangeCounts {
  files: number;
  added: number;
  removed: number;
}

export function changeCounts(changes: Changes | undefined): ChangeCounts | undefined {
  if (changes?.state !== "read") return undefined;
  return {
    files: changes.files.length,
    added: changes.files.reduce((sum, { added }) => sum + (added ?? 0), 0),
    removed: changes.files.reduce((sum, { removed }) => sum + (removed ?? 0), 0),
  };
}

/** The first changed file whose recorded owner is not whose code this branch may change. */
export function ownerMismatch(
  changes: Changes | undefined,
  landing: Landing | undefined,
): { path: string; owner: OwnerSide } | undefined {
  const side = landingSide(landing);
  if (!side || changes?.state !== "read") return undefined;
  const file = changes.files.find(({ owner }) => owner !== undefined && owner !== side);
  return file?.owner ? { path: file.path, owner: file.owner } : undefined;
}

const readyOf = ({ publication }: PlaceFacts) =>
  publication?.state === "ready" ? publication : undefined;

/** The remote head the thread's own pushes made; a request it started from was there before them. */
function onRemote(facts: PlaceFacts) {
  const { changes, thread } = facts;
  const { landsIn, pushedHead } = thread;
  const head = readyOf(facts)?.observedHead;
  if (pushedHead || landsIn?.target !== "request") return head;
  return changes?.state === "read" && changes.head === head && head !== landsIn.head
    ? head
    : undefined;
}
/** Whether the thread pushed its branch, by its record or by the remote. */
const wasPushed = (facts: PlaceFacts) => !!(facts.thread.pushedHead ?? onRemote(facts));

/** What says everything the branch holds is on its remote: the remote as last read, or the thread's own record. */
function pushedAll(facts: PlaceFacts): "read" | "recorded" | undefined {
  const { changes, publication, thread } = facts;
  if (changes?.state !== "read" || changes.uncommitted) return undefined;
  if (changes.head === onRemote(facts)) return "read";
  const back =
    readyOf(facts)?.movedBack || (publication?.state === "unavailable" && publication.gone);
  return changes.head === thread.pushedHead && !back ? "recorded" : undefined;
}

function pushWords(facts: PlaceFacts): string {
  const { changes, thread } = facts;
  if (!changes || changes.state === "reading") return "reading";
  if (changes.state !== "read") return "not read";
  if (pushedAll(facts)) return "Pushed";
  if (wasPushed(facts) && (changes.uncommitted || changes.head !== thread.pushedHead))
    return "changed since the push";
  return "not pushed";
}

function here({ live }: PlaceFacts, busy: "Reading" | "Editing"): NonNullable<RailLine["mark"]> {
  if (live === "waiting") return { words: "Waiting for you", tone: "warning" };
  return live ? { words: busy, tone: "work", spin: true } : { words: "Here", tone: "work" };
}

/** "osdu/…/legal": a project by its group and its name. */
function shortProject(project: string): string {
  const parts = project.split("/");
  return parts.length > 2 ? `${parts[0]}/…/${parts.at(-1)}` : project;
}

function behindWords({ upstream, clock }: PlaceFacts): string | undefined {
  if (upstream?.behind === undefined || !upstream.at) return undefined;
  return `${upstream.behind} behind at the ${clock(upstream.at)} sweep`;
}

/** Where the code comes from: upstream and the fork on one line that opens, or the one repository. */
function sourceLine(facts: PlaceFacts, base: string): RailLine {
  const { fork, upstream, scope } = facts;
  const behind = behindWords(facts);
  if (scope === "service" && upstream)
    return {
      id: "source",
      icon: "upstream",
      tone: "upstream",
      value: shortProject(upstream.project),
      to: fork?.repository ?? "fork not read yet",
      note: base,
      opens: [
        {
          id: "upstream",
          label: "Upstream · GitLab · read only",
          value: upstream.project,
          url: upstream.url,
          ...(behind ? { sub: behind } : {}),
        },
        {
          id: "fork",
          label: "Fork · GitHub · origin",
          value: fork?.repository ?? "Not read yet",
          ...(fork ? { url: fork.url } : {}),
          sub: base,
        },
      ],
    };
  return {
    id: "source",
    icon: "github",
    tone: fork ? "fork" : "off",
    value: fork?.repository ?? "Not read yet",
    ...(fork ? { url: fork.url } : { dim: true as const }),
    note: base,
  };
}

function askingLines(facts: PlaceFacts): RailLine[] {
  const { journey } = facts;
  const source = sourceLine(facts, "main");
  if (journey.notCopied)
    return [
      source,
      {
        id: "copy",
        icon: "alert",
        tone: "warn",
        value: "Local copy",
        note: "not copied",
        detail: `${journey.notCopied.charAt(0).toUpperCase()}${journey.notCopied.slice(1)}. Answers come from the sweep.`,
        actions: ["readiness"],
      },
    ];
  const gone = journey.discarded;
  return [
    source,
    {
      id: "branch",
      icon: "branch",
      tone: "fork",
      value: "main",
      note: gone ? "no branch" : "no branch yet",
      ...(gone
        ? { detail: `${gone.branch} discarded at ${facts.clock(gone.at)}. Nothing was pushed.` }
        : {}),
      mark: here(facts, "Reading"),
    },
  ];
}

/** The sweep takes precedence over the state at publication. Older threads opened drafts. */
const isDraft = ({ requestState, journey, thread }: PlaceFacts) =>
  requestState === "draft" ||
  (requestState === undefined &&
    (thread.request?.draft ??
      (journey.opened !== undefined && journey.opened.request?.url === thread.request?.url)));

/** "main" in the fork, "upstream master" upstream, or whose branch it is until that was read. */
const mergesInto = (landing: Branched, base: string | undefined) =>
  goesUpstream(landing) ? `upstream ${base ?? ""}`.trimEnd() : (base ?? "the fork");

/** A check is read about once a minute while one is unfinished; a read older than this is not kept fresh. */
const FRESH_MS = 2 * 60_000;
/** GitHub lists a new head's checks some time after the push. */
const EMPTY_GRACE_MS = 60_000;
const ROWS = 3;

const ownRequest = (request: NonNullable<Definition["request"]>) => ({
  repository: request.repository,
  number: request.requestNumber,
});

/** What says which request a thread has, its head, its state and its checks. */
export type RequestFacts = Pick<
  PlaceFacts,
  "thread" | "requestState" | "requestSweptAt" | "requestRead"
> & { journey: { push?: { head?: string | undefined; at: number } } };

/** The read that belongs to the thread's request as it stands now, not to one before it. */
function ownRead(facts: RequestFacts): RequestRead | undefined {
  const { requestRead, thread } = facts;
  if (!requestRead || !thread.request) return undefined;
  const { request } = requestRead;
  return request === undefined || sameRequest(request ?? undefined, ownRequest(thread.request))
    ? requestRead
    : undefined;
}

/** The request's head as last known: the newer of the one the forge gave and the thread's own push. */
export function requestHead(facts: RequestFacts): string | undefined {
  const { push } = facts.journey;
  const read = ownRead(facts);
  return push?.head && push.at > (read?.headAt ?? 0) ? push.head : read?.head;
}

/** The last good read, while it is of the request's newest head. */
function headRead(facts: RequestFacts) {
  const read = ownRead(facts)?.read;
  return read && read.head === requestHead(facts) ? read : undefined;
}

/** The state the forge gave with its read, unless a sweep read the request later. */
function forgeState(facts: RequestFacts) {
  const { requestState, requestSweptAt } = facts;
  const read = ownRead(facts);
  const later = Date.parse(requestSweptAt ?? "") > (read?.headAt ?? 0);
  return later && requestState !== undefined ? undefined : read?.request?.state;
}

/** Whether the thread's request is open, a draft or finished, by whichever read it last. */
export function requestStateNow(facts: RequestFacts): PlaceFacts["requestState"] {
  const said = forgeState(facts);
  return said === "merged" || said === "closed" ? "finished" : (said ?? facts.requestState);
}

/**
 * Whether the sweep read the request's newest head. It names no head, so it speaks only for the one
 * the thread pushed before it, and not once the forge later gave another.
 */
function sweptHead(facts: RequestFacts): boolean {
  const { push } = facts.journey;
  const at = Date.parse(facts.requestSweptAt ?? "");
  const { head, headAt } = ownRead(facts) ?? {};
  return (!push || at > push.at) && (headAt === undefined || at >= headAt || head === push?.head);
}

/**
 * How many checks failed on the open request's newest head. `swept` is what the sweep says, which
 * stands in only while the forge has given no checks.
 */
export function failedOnHead(facts: RequestFacts, swept?: number): number | undefined {
  if (requestStateNow(facts) === "finished") return undefined;
  if (!ownRead(facts)?.read) return sweptHead(facts) ? swept : undefined;
  const read = headRead(facts);
  return read && checkCounts(read.rows).failed;
}

export function checksLine(facts: PlaceFacts, now: number): ChecksLine | undefined {
  const { request } = facts.thread;
  const unread = ownRead(facts)?.unread;
  const { push } = facts.journey;
  if (request?.forge !== "github") return undefined;
  const head = requestHead(facts);
  const none = (sha: string): ChecksLine => ({
    tone: "quiet",
    mark: "waiting",
    lead: `No result for ${shortSha(sha)} yet`,
    failed: [],
  });
  const last = headRead(facts);
  if (!last) {
    if (unread && (!push || unread.at >= push.at))
      return {
        tone: "warn",
        mark: "unread",
        lead: "Checks not read",
        rest: unread.reason,
        failed: [],
      };
    return push?.head && head === push.head ? none(push.head) : undefined;
  }
  if (
    last.settled &&
    last.rows.length === 0 &&
    push?.head === last.head &&
    last.at - push.at < EMPTY_GRACE_MS
  )
    return none(last.head);
  const counts = checkCounts(last.rows);
  const unfinished = counts.running > 0 || !last.settled;
  const at = `read ${facts.clock(last.at)}`;
  const over = finishedWord(facts) !== undefined;
  const fresh = !unread && !over && now - last.at < FRESH_MS;
  const stale = !!unread || (unfinished && !fresh);
  const when = unfinished && fresh ? "reading every minute" : at;
  const rows = last.rows.filter(({ group }) => group === "failed");
  const failed = rows
    .slice(0, ROWS)
    .map(({ name, link }) => ({ name, url: link ?? `${request.url}/checks` }));
  const more =
    rows.length > ROWS ? { more: { count: rows.length - ROWS, url: `${request.url}/checks` } } : {};
  // Something on the head can be unfinished that no row shows yet.
  const said = (of: CheckCounts) =>
    unfinished && !of.running
      ? [of.failed && `${of.failed} failed`, "running", of.done && `${of.done} done`]
          .filter(Boolean)
          .join(" · ")
      : checkCountWords(of);
  const words = said(counts);
  if (stale) return { tone: "quiet", mark: "waiting", lead: `${words} · ${at}`, failed, ...more };
  if (counts.failed) {
    return {
      tone: "error",
      mark: "failed",
      lead: `${counts.failed} failed`,
      rest: [...(unfinished || counts.done ? [said({ ...counts, failed: 0 })] : []), when].join(
        " · ",
      ),
      failed,
      ...more,
    };
  }
  if (unfinished) return { tone: "work", mark: "spin", lead: words, rest: when, failed };
  if (!counts.done) return { tone: "quiet", lead: `${words} · ${at}`, failed };
  return { tone: "ok", mark: "passed", lead: "Passed", rest: `${words} · ${at}`, failed };
}

/** "merged 09:20" or "closed", as the forge or the sweep said; undefined while it is not finished. */
function finishedWord(facts: PlaceFacts): string | undefined {
  const { finished, clock } = facts;
  if (requestStateNow(facts) !== "finished") return undefined;
  const said = forgeState(facts);
  const as = said === "merged" || said === "closed" ? said : undefined;
  const time = finished?.at && (!as || as === finished.as) ? [clock(finished.at)] : [];
  const word = as ?? finished?.as;
  return word ? [word, ...time].join(" ") : "merged or closed";
}

/** "open", "merged 09:20", and where it came from when the forge itself was not read. */
function requestWords(facts: PlaceFacts, unread: boolean): string {
  const { requestState, requestSweptAt, journey, clock } = facts;
  const ready = readyOf(facts);
  const done = finishedWord(facts);
  if (done) return done;
  const said = forgeState(facts);
  if (said) return said;
  const word = isDraft(facts) ? "draft" : "open";
  if (requestState !== undefined && requestState !== "finished")
    return unread && requestSweptAt ? `${word} · at the ${clock(requestSweptAt)} sweep` : word;
  if (ready?.opens === "none" || ready?.elsewhere) return word;
  const { opened } = journey;
  return opened && opened.request?.url === facts.thread.request?.url
    ? `${word === "draft" ? "draft opened" : "opened"} ${clock(opened.at)}`
    : "not read yet";
}

const CHECK_TONES: Readonly<Record<ChecksLine["tone"], StationTone>> = {
  work: "work",
  ok: "ok",
  error: "error",
  warn: "warn",
  quiet: "fork",
};

function requestLine(
  facts: PlaceFacts,
  landing: Branched,
  base: string | undefined,
  now: number,
): RailLine {
  const { request } = facts.thread;
  const gitlab = goesUpstream(landing);
  const into = base ?? (gitlab ? "upstream" : "the fork");
  if (!request)
    return {
      id: "request",
      icon: "pull",
      tone: "off",
      value: `${gitlab ? "MR" : "PR"} into ${into}`,
      dim: true,
      note: wasPushed(facts) ? "not confirmed" : "not opened",
    };
  const checks = checksLine(facts, now);
  const unread = checks?.tone === "warn";
  return {
    id: "request",
    icon: "pull",
    tone: checks ? CHECK_TONES[checks.tone] : "fork",
    value: requestName(request),
    url: request.url,
    ...(unread ? { dim: true as const } : {}),
    note: `into ${ownRead(facts)?.request?.base ?? into} · ${requestWords(facts, unread || request.forge === "gitlab")}`,
    ...(checks ? { checks } : {}),
  };
}

function branchLine(facts: PlaceFacts, landing: Branched): RailLine {
  const counts = changeCounts(facts.changes);
  const mismatch = ownerMismatch(facts.changes, landing);
  const mark = here(facts, "Editing");
  return {
    id: "branch",
    icon: "branch",
    tone: "fork",
    value: landing.branch,
    note: pushWords(facts),
    mark: mismatch ? { ...mark, tone: "warning" } : mark,
    ...(counts?.files ? { changes: counts } : {}),
    ...(mismatch
      ? { detail: `${mismatch.owner === "fork" ? "The fork" : "Upstream"} owns a changed file` }
      : {}),
  };
}

/** Where a branch for upstream is pushed, when that is not upstream itself. */
function pushLine(facts: PlaceFacts): RailLine | undefined {
  const { publication, upstream } = facts;
  const line = { id: "push", icon: "push", tone: "off", dim: true } as const;
  if (publication?.state === "unavailable")
    return {
      ...line,
      value: "Push remote: none",
      ...(publication.url ? {} : { detail: publication.reason }),
      actions: [...(publication.url ? (["open-upstream"] as const) : []), "check-again"],
    };
  if (publication?.state === "not read")
    return {
      ...line,
      value: "Push remote: not read",
      detail: publication.reason,
      actions: ["check-again"],
    };
  if (publication?.state !== "ready") return { ...line, value: "Push remote: reading" };
  const own = publication.pushRepository;
  if (!own) return undefined;
  return {
    id: "push",
    icon: "push",
    tone: "fork",
    value: own,
    ...(upstream ? { url: new URL(`/${own}`, upstream.url).href } : {}),
    note: "your fork",
  };
}

function branchedLines(facts: PlaceFacts, landing: Branched, now: number): RailLine[] {
  const base = landingBase(landing, facts.publication);
  const branch = branchLine(facts, landing);
  const request = requestLine(facts, landing, readyOf(facts)?.elsewhere?.base ?? base, now);
  if (!goesUpstream(landing)) return [sourceLine(facts, base ?? "main"), branch, request];
  const { upstream } = facts;
  const source: RailLine[] = upstream
    ? [
        {
          id: "source",
          icon: "gitlab",
          tone: "upstream",
          value: upstream.project,
          url: upstream.url,
          note: base ?? "default branch not read yet",
        },
      ]
    : [];
  const push = landing.target === "upstream" ? pushLine(facts) : undefined;
  const none = facts.publication?.state === "unavailable" && !facts.thread.request;
  return [...source, branch, ...(push ? [push] : []), ...(none ? [] : [request])];
}

const repositoryId = (repository: string) =>
  (repository.split("/").at(-1) ?? repository).replace(/^osdu-spi-/u, "");

/** "partition" from a card's target repository. */
export const cardFork = (card: Card) => repositoryId(card.target.repo);
/** "PR #273" or "Sync Template": what an approved card does. */
export const cardSubject = (card: Card) => {
  const number = cardNumber(card);
  return number === undefined ? "Sync Template" : `PR #${number}`;
};
/** The pull request a card merges, and its page. */
export function cardNumber({ tool, args }: Card): number | undefined {
  const number =
    tool === "merge_pr" && args && typeof args === "object" && !Array.isArray(args)
      ? args.number
      : undefined;
  return typeof number === "number" ? number : undefined;
}
export function cardUrl(card: Card): string | undefined {
  const number = cardNumber(card);
  return number === undefined ? undefined : `https://github.com/${card.target.repo}/pull/${number}`;
}

/** The checks and commits a merge was offered on, in short words; only what the card binds. */
export function cardFacts(card: Card): string[] {
  const bound = new Map(card.bindings.map(({ name, value }) => [name, value]));
  const words: string[] = [];
  const short = (value: unknown) =>
    typeof value === "string" && /^[0-9a-f]{7,64}$/u.test(value) ? value.slice(0, 7) : undefined;
  const template = short(bound.get("templateCommit")) ?? short(bound.get("templateTarget"));
  if (template) words.push(`Template ${template}`);
  const head = short(bound.get("headSha"));
  if (head) words.push(`head ${head}`);
  const checks = bound.get("Required checks");
  if (typeof checks === "string" && checks)
    words.push(/:\s*(?!green\b)\w+/u.test(checks) ? "checks not all passed" : "checks passed");
  else if (bound.has("Checks not required")) words.push("no required checks");
  return words;
}

function writeLine({ clock }: PlaceFacts, card: Card): RailLine {
  const merge = card.tool === "merge_pr";
  const subject = cardSubject(card);
  const url = cardUrl(card);
  const said = (...words: readonly string[]) => [cardFork(card), ...words].join(" · ");
  const line = { id: `write:${card.id}`, ...(url ? { url } : {}) };
  const asks = merge ? `Merge ${subject}` : "Run Sync Template";
  const merged = card.outcome?.mergedAt;
  switch (card.state) {
    case "pending":
      return {
        ...line,
        icon: "question",
        tone: "warn",
        value: asks,
        detail: said("into main", ...cardFacts(card).filter((word) => word.includes("checks"))),
        mark: { words: "Waiting for you", tone: "warning" },
      };
    case "applied":
      return {
        ...line,
        icon: "ok",
        tone: "ok",
        value: merge ? `${subject} merged` : "Sync Template ran",
        detail: said("into main", ...(merged === undefined ? [] : [clock(merged)])),
      };
    case "declined":
      return {
        ...line,
        icon: "pull",
        tone: "off",
        value: merge ? `${subject} still open` : "Sync Template not run",
        detail: said("you declined"),
      };
    default: {
      const settled =
        card.state === "approved" || card.state === "waiting" || card.state === "executing";
      return {
        ...line,
        icon: settled ? "pull" : "alert",
        tone: settled ? "work" : "warn",
        value: asks,
        detail: said(
          card.outcome?.reason ??
            (settled ? "approved · not confirmed yet" : "its outcome is not known"),
        ),
      };
    }
  }
}

/** The rail: where the thread works, from the code it reads to the request it opens, a line each. */
export function threadRail(facts: PlaceFacts, now: number): RailLine[] {
  const writes = facts.journey.writes.map((card) => writeLine(facts, card));
  if (facts.scope === "program")
    return [
      {
        id: "program",
        icon: "layers",
        tone: "fork",
        value: "Every fork",
        note: "no local code",
        detail: "Reads the sweep. Writes go through approvals.",
        ...(facts.live ? { mark: here(facts, "Reading") } : {}),
      },
      ...writes,
    ];
  const landing = branchOf(facts.thread.landsIn);
  return [...(landing ? branchedLines(facts, landing, now) : askingLines(facts)), ...writes];
}

export type LandingAction =
  | { kind: "open"; words: string; forge: "github" | "gitlab"; disabled?: string }
  | { kind: "push"; words: string; updates?: number; disabled?: string };

/** The bar above the composer: what the branch changed and the one step that sends it on. */
export interface ChangesBar {
  counts: ChangeCounts;
  branch: string;
  forge: "github" | "gitlab";
  where: string;
  /** Everything the branch holds is on its remote, and what says so. */
  pushed?: "read" | "recorded";
  /** Nothing the branch holds has left this machine. */
  discards: boolean;
  action?: LandingAction;
  /** Why the action is off, when nothing else on the bar says it. */
  blocked?: string;
  request?: { words: string; url: string };
  /** The first `.github/` path in the push and what must be typed to send it. */
  guard?: { path: string; expects: string; kind: "request" | "branch" };
}

export function changesBar(facts: PlaceFacts): ChangesBar | undefined {
  const landing = branchOf(facts.thread.landsIn);
  const counts = changeCounts(facts.changes);
  if (!landing || !counts || counts.files === 0) return undefined;
  const { publication, thread } = facts;
  const { request } = thread;
  const gitlab = goesUpstream(landing);
  const forge = gitlab ? "gitlab" : "github";
  const ready = readyOf(facts);
  const { elsewhere } = ready ?? {};
  const into =
    elsewhere?.base ?? landingBase(landing, publication) ?? mergesInto(landing, undefined);
  const all = pushedAll(facts);
  const noRemote = publication?.state === "unavailable" && publication.url !== undefined;
  const blocked = ready
    ? (elsewhere?.reason ??
      (ready.observedHead === undefined ? "The branch's remote was not read" : undefined))
    : (publication?.state === "unavailable" && !noRemote) || publication?.state === "not read"
      ? publication.reason
      : undefined;
  const disabled =
    blocked ??
    (noRemote ? "No remote to push to" : ready ? undefined : "SPI Code is reading where this goes");
  const short = gitlab ? "MR" : "PR";
  const finished = !!request && !all && facts.requestState === "finished";
  const startedFrom = landing.target === "request";
  const action: LandingAction | undefined =
    !request || (finished && !startedFrom)
      ? {
          kind: "open",
          words: `Create draft ${short}…`,
          forge,
          ...(disabled ? { disabled } : {}),
        }
      : all
        ? undefined
        : {
            kind: "push",
            words: `Push to ${requestName(request)}${finished ? "'s branch" : ""}`,
            ...(finished ? {} : { updates: request.requestNumber }),
            ...(disabled ? { disabled } : {}),
          };
  return {
    counts,
    branch: landing.branch,
    forge,
    where: all
      ? "Pushed · up to date"
      : finished && startedFrom
        ? "Merged or closed"
        : request && !finished && !elsewhere
          ? `Updates ${requestName(request)}`
          : publication?.state === "unavailable"
            ? "No push remote"
            : `${short} → ${into}`,
    ...(all ? { pushed: all } : {}),
    discards: !wasPushed(facts) && !request,
    ...(action ? { action } : {}),
    ...(action && blocked ? { blocked } : {}),
    ...(request
      ? {
          request: {
            words: `${requestName(request)}${isDraft(facts) ? " · Draft" : ""}`,
            url: request.url,
          },
        }
      : {}),
    // The host asks for the number of a request the push goes to, finished or not, else for the base.
    ...(ready?.githubConfirmation && action
      ? {
          guard: {
            path: ready.guardedPath ?? ".github/",
            ...(request && action.kind === "push"
              ? { expects: String(request.requestNumber), kind: "request" as const }
              : { expects: into, kind: "branch" as const }),
          },
        }
      : {}),
  };
}

/** What opening the request will do, for the confirmation's title and rows. */
export function openingWords(facts: PlaceFacts) {
  const landing = branchOf(facts.thread.landsIn);
  if (!landing || facts.publication?.state !== "ready") return undefined;
  const { publication } = facts;
  const gitlab = goesUpstream(landing);
  const own = publication.pushRepository;
  const base = landingBase(landing, publication);
  const repository = publication.repository;
  return {
    title: gitlab
      ? `Push ${landing.branch} to ${own ? "your GitLab fork" : "upstream"} and open a draft merge request`
      : `Push ${landing.branch} and open a draft pull request`,
    rows: gitlab
      ? [
          ["Into", `GitLab · ${[repository, base].filter(Boolean).join(" · ")}`],
          ["Push to", own ? `your fork · ${own}` : "upstream, a spi/ branch"],
        ]
      : [
          ["Repository", `GitHub · ${repository ?? facts.fork?.repository ?? "origin"}`],
          ["Into", `${mergesInto(landing, base)}, the branch's base`],
          ["Push to", "origin, a spi/ branch"],
        ],
    button: `Push and open draft ${gitlab ? "MR" : "PR"}`,
  } as const;
}
