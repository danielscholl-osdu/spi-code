// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Card } from "./cards.js";
import type { ThreadMessageSchema, ThreadWireEvent } from "./threads.js";

type Wire = ReturnType<(typeof ThreadMessageSchema)["parse"]>;
type Payload<T extends Wire["type"]> = Extract<Wire, { type: T }>["payload"];
type Definition = Payload<"threads.result">["threads"][number]["thread"];
type Landing = NonNullable<Definition["landsIn"]>;
type Changes = Payload<"thread.changes.result">["changes"] | { state: "reading" };
type Publication = Payload<"thread.publication.result">["publication"] | { state: "reading" };
type Pushed = Extract<ThreadWireEvent, { type: "thread.pushed" }>;

export type StationTone = "upstream" | "fork" | "work" | "ok" | "warn" | "off";
export type StationIcon =
  | "upstream"
  | "github"
  | "gitlab"
  | "branch"
  | "pull"
  | "alert"
  | "layers"
  | "ok"
  | "question"
  | "folder";
export type StationAction = "open-upstream" | "check-again" | "readiness";

/** One stop on a thread's rail: a place its work comes from or goes to. */
export interface RailStation {
  id: string;
  icon: StationIcon;
  tone: StationTone;
  label: string;
  value: string;
  url?: string;
  sub?: string;
  /** Where Copilot is, or where the operator is waited for. */
  mark?: { words: string; tone: "work" | "warning"; spin?: true };
  changes?: { files: number; added: number; removed: number };
  actions?: readonly StationAction[];
  /** What the line that leads here says. */
  joint?: string;
  /** The line that leads here is not reached yet. */
  dashed?: true;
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
  /** What the turn is doing; absent when none runs. */
  live?: "reading" | "editing" | undefined;
  /** An operator's clock time. */
  clock(at: string | number): string;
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

function branchWords(facts: PlaceFacts, landing: Branched, mismatch: boolean): string {
  const { changes, thread } = facts;
  const request = thread.request;
  if (!changes || changes.state === "reading") return "Reading the branch";
  if (changes.state !== "read") return "The branch was not read";
  const finished = facts.requestState === "finished";
  if (pushedAll(facts)) {
    if (!request) return `Pushed · ${goesUpstream(landing) ? "MR" : "PR"} not confirmed`;
    if (finished) return "Pushed · up to date";
    return landing.target === "request"
      ? `Pushed · ${requestName(request)} updated`
      : `Pushed · up to date with the ${request.forge === "github" ? "PR" : "MR"}`;
  }
  if (wasPushed(facts) && (changes.uncommitted || changes.head !== thread.pushedHead))
    return "Changed since the last push";
  if (mismatch)
    return `Not pushed · ${goesUpstream(landing) ? "the fork" : "upstream"} owns a changed file`;
  if (changes.files.length === 0) return "No changes yet";
  if (landing.target === "request" && request && !finished)
    return `Not pushed · Push to ${requestName(request)} updates it`;
  return "Not pushed";
}

function here(facts: PlaceFacts, live: "Reading" | "Editing"): NonNullable<RailStation["mark"]> {
  return facts.live ? { words: live, tone: "work", spin: true } : { words: "Here", tone: "work" };
}

function upstreamStation(facts: PlaceFacts, sub?: string): RailStation[] {
  if (facts.scope !== "service" || !facts.upstream) return [];
  const { project, url } = facts.upstream;
  return [
    {
      id: "upstream",
      icon: "gitlab",
      tone: "upstream",
      label: sub ? "Upstream · GitLab" : "Upstream · GitLab · read only",
      value: project,
      url,
      ...(sub ? { sub } : {}),
    },
  ];
}

function behindWords({ upstream, clock }: PlaceFacts): string | undefined {
  if (upstream?.behind === undefined || !upstream.at) return undefined;
  return `${upstream.behind} behind at the ${clock(upstream.at)} sweep`;
}

function forkStation(facts: PlaceFacts, sub: string, joint?: string): RailStation {
  const label =
    facts.scope === "service" ? "Fork · GitHub · origin" : "Repository · GitHub · origin";
  return {
    id: "fork",
    icon: "github",
    tone: facts.fork ? "fork" : "off",
    label,
    value: facts.fork?.repository ?? "Not read yet",
    ...(facts.fork ? { url: facts.fork.url } : {}),
    sub,
    ...(joint ? { joint } : {}),
  };
}

function askingStations(facts: PlaceFacts): RailStation[] {
  const { journey } = facts;
  const upstream = upstreamStation(facts);
  const fork = forkStation(
    facts,
    "main · a shared copy, read only",
    upstream.length ? behindWords(facts) : undefined,
  );
  if (journey.notCopied)
    return [
      ...upstream,
      { ...fork, sub: "main" },
      {
        id: "copy",
        icon: "alert",
        tone: "warn",
        label: "Local copy",
        value: "Not copied",
        sub: `${journey.notCopied.charAt(0).toUpperCase()}${journey.notCopied.slice(1)}. Answers come from the sweep.`,
        actions: ["readiness"],
        joint: "Copy failed",
        dashed: true,
      },
    ];
  const gone = journey.discarded;
  return [
    ...upstream,
    { ...fork, mark: here(facts, "Reading") },
    gone
      ? {
          id: "branch",
          icon: "branch",
          tone: "off",
          label: "Branch",
          value: "None",
          sub: `Discarded at ${facts.clock(gone.at)}. Nothing was pushed.`,
          joint: "Branch discarded",
          dashed: true,
        }
      : {
          id: "branch",
          icon: "branch",
          tone: "off",
          label: "Branch",
          value: "None yet",
          sub: "Choose Lands in to start one",
          joint: "Lands in starts a branch",
          dashed: true,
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

function requestStation(
  facts: PlaceFacts,
  landing: Branched,
  base: string | undefined,
): RailStation {
  const { request } = facts.thread;
  const gitlab = goesUpstream(landing);
  const long = gitlab ? "Merge request" : "Pull request";
  const into = mergesInto(landing, base);
  if (!request)
    return {
      id: "request",
      icon: "pull",
      tone: "off",
      label: long,
      value: wasPushed(facts) ? "Not confirmed" : "Not opened",
      sub: gitlab ? `Into ${into}` : `Into ${into} · set by Lands in`,
      dashed: true,
    };
  const { publication } = facts;
  const finished = facts.requestState === "finished";
  const answered = publication?.state === "ready" && (publication.opens !== "none") === finished;
  const read = readyOf(facts)?.elsewhere
    ? "open"
    : facts.requestState
      ? `${finished ? "merged or closed" : "open"}${answered ? "" : " at the last sweep"}`
      : "pending until the next sweep reads it";
  return {
    id: "request",
    icon: "pull",
    tone: finished ? "off" : "work",
    label: `${long} · ${gitlab ? "GitLab" : "GitHub"}`,
    value: `${isDraft(facts) ? "Draft " : ""}${requestName(request)}`,
    url: request.url,
    sub: `Into ${into} · ${read}`,
  };
}

function branchStation(facts: PlaceFacts, landing: Branched, joint: string): RailStation {
  const counts = changeCounts(facts.changes);
  const mismatch = ownerMismatch(facts.changes, landing) !== undefined;
  return {
    id: "branch",
    icon: "branch",
    tone: mismatch ? "warn" : "work",
    label: "Branch · local",
    value: landing.branch,
    sub: branchWords(facts, landing, mismatch),
    ...(counts?.files ? { changes: counts } : {}),
    mark: { ...here(facts, "Editing"), ...(mismatch ? { tone: "warning" as const } : {}) },
    joint,
  };
}

function pushStation(facts: PlaceFacts): RailStation {
  const { publication, journey } = facts;
  const pushed = wasPushed(facts);
  const joint = pushed ? "Pushed to" : "Pushes to";
  if (publication?.state === "unavailable")
    return {
      id: "push",
      icon: "alert",
      tone: "warn",
      label: "Push remote",
      value: "None",
      sub: publication.url
        ? "You can't push to upstream and have no GitLab fork of it. SPI Code creates none."
        : publication.reason,
      actions: [...(publication.url ? (["open-upstream"] as const) : []), "check-again"],
      joint: "No remote to push to",
      dashed: true,
    };
  if (publication?.state !== "ready")
    return {
      id: "push",
      icon: "gitlab",
      tone: "off",
      label: "Push remote · GitLab",
      value: publication?.state === "not read" ? "Not read" : "Reading",
      sub:
        publication?.state === "not read"
          ? publication.reason
          : "SPI Code is asking GitLab where you can push",
      ...(publication?.state === "not read" ? { actions: ["check-again"] as const } : {}),
      joint: `${joint} GitLab`,
      dashed: true,
    };
  const own = publication.pushRepository;
  const at = facts.upstream?.url;
  const project = own ?? publication.repository;
  return {
    id: "push",
    icon: "gitlab",
    tone: "upstream",
    ...(at && project ? { url: new URL(`/${project}`, at).href } : {}),
    label: own ? "Push remote · GitLab · your fork" : "Push remote · GitLab · upstream",
    value: own ?? publication.repository ?? facts.upstream?.project ?? "Upstream",
    sub: own
      ? "You can't push to upstream, so the branch goes here"
      : "You can push here, so the branch goes to upstream itself",
    joint: `${joint} ${own || journey.push?.remote === "operator-fork" ? "your GitLab fork" : "upstream"}`,
    ...(pushed ? {} : { dashed: true as const }),
  };
}

function branchedStations(facts: PlaceFacts, landing: Branched): RailStation[] {
  const base = landingBase(landing, facts.publication);
  const { request } = facts.thread;
  if (landing.target === "request") {
    const gitlab = landing.forge === "gitlab";
    const from: RailStation = {
      id: "request",
      icon: "pull",
      tone: facts.requestState === "finished" ? "off" : "work",
      label: `Existing ${gitlab ? "merge" : "pull"} request · ${gitlab ? "GitLab" : "GitHub"}`,
      value: requestName(landing),
      ...(request ? { url: request.url } : {}),
      sub: `${facts.requestState === "finished" ? "Merged or closed" : facts.requestState === "draft" ? "Draft" : "Open"} · this thread started from it`,
      joint: `${requestName(landing)} into ${gitlab ? "upstream" : "the fork"}`,
    };
    const branch = branchStation(facts, landing, "Checked out its branch");
    if (gitlab) return [...upstreamStation(facts, "The merge request's project"), from, branch];
    return [
      ...upstreamStation(facts),
      forkStation(facts, "The pull request's repository", behindWords(facts)),
      from,
      branch,
    ];
  }
  const into = mergesInto(landing, base);
  const requestBase = readyOf(facts)?.elsewhere?.base ?? base;
  const requestInto = mergesInto(landing, requestBase);
  if (landing.target === "upstream") {
    const push = pushStation(facts);
    const opened = requestStation(facts, landing, requestBase);
    return [
      ...upstreamStation(facts, base ?? "Default branch not read yet"),
      branchStation(facts, landing, `Branched from ${base ?? "upstream"}`),
      push,
      {
        ...opened,
        ...(request
          ? { joint: `${isDraft(facts) ? "Draft MR" : "MR"} into ${requestInto}` }
          : push.value === "None"
            ? { sub: `Into ${into} · needs a push remote` }
            : { joint: "Opens a merge request" }),
      },
    ];
  }
  const upstream = upstreamStation(facts);
  return [
    ...upstream,
    forkStation(facts, into, upstream.length ? behindWords(facts) : undefined),
    branchStation(facts, landing, `Branched from origin/${into}`),
    {
      ...requestStation(facts, landing, requestBase),
      joint: request
        ? `${isDraft(facts) ? "Draft PR" : "PR"} into ${requestInto}`
        : "Create draft PR… pushes it to origin",
    },
  ];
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

function writeStation(facts: PlaceFacts, card: Card): RailStation {
  const merge = card.tool === "merge_pr";
  const subject = cardSubject(card);
  const url = cardUrl(card);
  const base = {
    id: `write:${card.id}`,
    label: cardFork(card),
    ...(url ? { url } : {}),
    joint: "One write asked for",
  };
  const merged = card.outcome?.mergedAt;
  switch (card.state) {
    case "pending":
      return {
        ...base,
        icon: "question",
        tone: "warn",
        value: merge ? `Merge ${subject}` : "Run Sync Template",
        sub: ["Into main", ...cardFacts(card).filter((word) => word.includes("checks"))].join(
          " · ",
        ),
        mark: { words: "Waiting for you", tone: "warning" },
      };
    case "applied":
      return {
        ...base,
        icon: "ok",
        tone: "ok",
        value: merge ? `${subject} merged` : "Sync Template ran",
        sub: merged === undefined ? "Into main" : `Into main · ${facts.clock(merged)}`,
      };
    case "declined":
      return {
        ...base,
        icon: "pull",
        tone: "off",
        value: merge ? `${subject} still open` : "Sync Template not run",
        sub: "You declined",
      };
    default: {
      const settled =
        card.state === "approved" || card.state === "waiting" || card.state === "executing";
      return {
        ...base,
        icon: settled ? "pull" : "alert",
        tone: settled ? "work" : "warn",
        value: merge ? `Merge ${subject}` : "Run Sync Template",
        sub:
          card.outcome?.reason ??
          (settled ? "Approved · not confirmed yet" : "Its outcome is not known"),
      };
    }
  }
}

/** The rail: where the thread works, from the code it reads to the request it opens. */
export function threadStations(facts: PlaceFacts): RailStation[] {
  const writes = facts.journey.writes.map((card) => writeStation(facts, card));
  if (facts.scope === "program")
    return [
      {
        id: "program",
        icon: "layers",
        tone: "fork",
        label: "Every fork · GitHub and GitLab",
        value: "No local code",
        sub: "Reads the sweep. Writes go through approvals.",
        ...(facts.live ? { mark: here(facts, "Reading") } : {}),
      },
      ...writes,
    ];
  const landing = branchOf(facts.thread.landsIn);
  return [...(landing ? branchedStations(facts, landing) : askingStations(facts)), ...writes];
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
