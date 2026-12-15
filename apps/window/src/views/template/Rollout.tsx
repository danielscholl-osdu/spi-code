// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type {
  Link,
  SlotState,
  TemplateProjection,
  TodayMember,
  ViewSnapshot,
} from "@spi-code/contracts";
import { useEffect, useRef } from "react";
import {
  navigate,
  openEvidence,
  routeHash,
  setOpenSelection,
  useOpenSelection,
} from "../../app/navigation.js";
import { useNow } from "../../components/evidence/useNow.js";
import { Octicon, type OcticonName } from "../../components/icons/Octicon.js";
import { LinkPill } from "../../components/kit/LinkPill.js";
import type { OpenedContent } from "../../components/opened-body/content.js";
import { OpenedBody } from "../../components/opened-body/OpenedBody.js";
import { plainTitle } from "../../text.js";
import { AskAboutThis, useAskAbout } from "../../threads/AskAboutThis.js";
import { useForkPending } from "../../threads/PendingRequests.js";
import { RequestOwner } from "../../threads/RequestOwner.js";
import { clockTime, dayClock } from "../../time.js";
import { Ago } from "../today/parts.js";
import "./rollout.css";

type Projection = TemplateProjection;
export type Stage = NonNullable<Projection["stages"]>[number]["stage"];
type Tone = "ok" | "bad" | "warn" | "run" | "muted";

/** Stages as the track and the table order them: Stopped and Not read lead the table. */
const FLOW: readonly Stage[] = [
  "Deliver",
  "Review",
  "Merge",
  "Verify",
  "Current",
  "Stopped",
  "Not read",
];
const TABLE: readonly Stage[] = ["Stopped", "Not read", "Deliver", "Review", "Merge", "Verify"];
const STATE_WORD: Readonly<Record<NonNullable<Projection["status"]>["state"], string>> = {
  "not-read": "Not read",
  stopped: "Stopped",
  held: "Held",
  ready: "Ready to deliver",
  rolling: "Rolling out",
  current: "Current",
};

export const sectionId = (stage: Stage) => `rollout-${stage.toLowerCase().replace(" ", "-")}`;

function rolloutVisual({ briefing }: Pick<ViewSnapshot, "briefing">) {
  const visual = briefing.places?.find(({ place }) => place === "engineering")?.visual;
  return visual?.kind === "rollout" ? visual : undefined;
}

/** The projection core supplied for the Template tab, or undefined before any rollout was read. */
export function rolloutProjection(snapshot: Pick<ViewSnapshot, "briefing">) {
  return rolloutVisual(snapshot)?.projection;
}

/** An older sweep's stage as a rollout stage; one whose cause these stages do not read is Not read. */
const LEGACY_STAGE: Readonly<Record<Projection["forks"][number]["stage"], Stage>> = {
  dispatching: "Deliver",
  "to-dispatch": "Deliver",
  waiting: "Deliver",
  "pr-open": "Review",
  checking: "Review",
  "merged-verifying": "Verify",
  current: "Current",
  verified: "Current",
  failed: "Not read",
  unread: "Not read",
};
const LEGACY_SLOT: Readonly<Partial<Record<SlotState, Stage>>> = {
  empty: "Deliver",
  waiting: "Review",
  done: "Current",
};

/** Each fork's stage: core's, else read from an older sweep's projection or slots. */
export function rolloutStages(
  snapshot: Pick<ViewSnapshot, "briefing">,
): readonly { service: string; stage: Stage; note?: string | undefined }[] {
  const visual = rolloutVisual(snapshot);
  if (!visual) return [];
  if (visual.projection?.stages) return visual.projection.stages;
  if (visual.projection)
    return visual.projection.forks.map(({ service, stage, prTarget }) => ({
      service,
      stage:
        prTarget === "older" && LEGACY_STAGE[stage] === "Review" ? "Deliver" : LEGACY_STAGE[stage],
    }));
  return visual.slots.map(({ service, state }) => ({
    service,
    stage: LEGACY_SLOT[state] ?? "Not read",
  }));
}

/** An icon whose word is its title and its accessible name (T17). */
function Mark({ icon, tone, word }: { icon: OcticonName; tone: Tone; word: string }) {
  return (
    <span className="rollout-mark" data-tone={tone} role="img" aria-label={word} title={word}>
      <Octicon name={icon} size={14} />
    </span>
  );
}

type Icon = { icon: OcticonName; tone: Tone; word: string };
type Row = NonNullable<Projection["rows"]>[number];
type MainRun = NonNullable<Row["mainRun"]>;
type VerifyWait = NonNullable<Row["verify"]>;
const CHECKS_RED = /^(fails |checks red$)/;
const MAIN_RUN: Readonly<Record<MainRun, Icon>> = {
  running: { icon: "dotFill", tone: "run", word: "Main running" },
  green: { icon: "check", tone: "ok", word: "Main green" },
  red: { icon: "x", tone: "bad", word: "Main red" },
  "not-read": { icon: "dotFill", tone: "muted", word: "Main not read" },
};

/** The checks a fork's row shows, from the gates core read for its PR or its main run. */
function checksOf(stage: Stage, gates: readonly string[], main?: MainRun): Icon | undefined {
  if (stage === "Stopped") return { icon: "x", tone: "bad", word: "Main red" };
  if (stage === "Verify") return main ? MAIN_RUN[main] : undefined;
  if (stage !== "Review" && stage !== "Merge") return undefined;
  const red = gates.find((gate) => CHECKS_RED.test(gate));
  if (red) return { icon: "x", tone: "bad", word: `Checks red: ${red}` };
  if (gates.includes("environment failure"))
    return { icon: "x", tone: "warn", word: "Environment failure" };
  const running = gates.find((gate) => gate.startsWith("checks running"));
  if (running) return { icon: "dotFill", tone: "run", word: `Checks running${running.slice(14)}` };
  if (gates.includes("checks not read"))
    return { icon: "dotFill", tone: "muted", word: "Checks not read" };
  return { icon: "check", tone: "ok", word: "Required checks green" };
}

/** The review a fork's row shows, from the same gates. */
function reviewOf(stage: Stage, gates: readonly string[]): Icon | undefined {
  if (stage === "Stopped") return { icon: "gitMerge", tone: "muted", word: "Merged" };
  if (stage !== "Review" && stage !== "Merge") return undefined;
  if (gates.includes("changes requested"))
    return { icon: "x", tone: "bad", word: "Changes requested" };
  if (gates.includes("needs review")) return { icon: "eye", tone: "warn", word: "Needs review" };
  if (gates.includes("review not read"))
    return { icon: "eye", tone: "muted", word: "Review not read" };
  return { icon: "checkCircle", tone: "ok", word: "Approved" };
}

export type Fork = {
  service: string;
  stage: Stage;
  note?: string | undefined;
  gates: readonly string[];
  pr?: Link | undefined;
  member?: TodayMember | undefined;
  tag?: { text: string; reason: string; off: boolean } | undefined;
  wave?: { n: number; after?: string | undefined } | undefined;
  mainRun?: MainRun | undefined;
  merged?: Row["merged"] | undefined;
  verify?: VerifyWait | undefined;
};

/** A Verify row's one tag: what its merge waits on (T15). */
const VERIFY_TAG: Readonly<
  Record<VerifyWait["state"], { text: string; tone?: Tone; title: string }>
> = {
  running: { text: "CI running", tone: "run", title: "Main's CI is running on the merge" },
  filtered: { text: "no CI run", title: "The merge changed only files CI skips" },
  awaiting: { text: "CI not started", title: "No main run has started on the merge yet" },
  held: { text: "can't read CI", tone: "warn", title: "Main's CI could not be read" },
  failed: { text: "CI failed", tone: "bad", title: "Main's CI did not pass on the merge" },
};

/** Why a filtered merge starts no CI run, from the top folders it changed. */
function filteredWhy(folders: readonly string[] | undefined): string {
  if (!folders?.length) return "Only files CI skips changed.";
  const named =
    folders.length === 1 ? folders[0] : `${folders.slice(0, -1).join(", ")} and ${folders.at(-1)}`;
  return `Only ${named} files changed, and CI skips those.`;
}

const GATES_NOT_READ = ["checks not read", "review not read"];

/** Each fork once, with core's stage, note, gates, row tag and wave, and the PR the sweep read for it. */
export function rolloutForks(snapshot: ViewSnapshot, projection: Projection | undefined): Fork[] {
  const members = (snapshot.briefing.lines ?? []).flatMap(({ rollout, members }) =>
    rollout ? members : [],
  );
  return rolloutStages(snapshot).map(({ service, stage, note }) => {
    const gates = projection?.gates
      ? (projection.gates.find((entry) => entry.service === service)?.gates ?? [])
      : GATES_NOT_READ;
    const row = projection?.rows?.find((entry) => entry.service === service);
    const member = members.find(({ fork }) => fork === service);
    const door = snapshot.services
      ?.find((entry) => entry.service === service)
      ?.home?.doors.find(({ id }) => id === "template")?.prs[0];
    const pr: Link | undefined =
      member?.primary?.kind === "pr"
        ? member.primary
        : door && { kind: "pr", label: `PR #${door.number}`, url: door.url };
    return {
      service,
      stage,
      note,
      gates,
      pr,
      member,
      tag: row?.tag,
      wave: row?.wave,
      mainRun: row?.mainRun,
      merged: row?.merged,
      verify: row?.verify,
    };
  });
}

/** The most pips the lanes fact draws; its words carry the real count. */
const PIPS = 10;

function length(since: string, now: number): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(since)) / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  return hours % 24 ? `${Math.floor(hours / 24)} d ${hours % 24} h` : `${Math.floor(hours / 24)} d`;
}

/** The state and its length, then the next sync, the lanes and the target, each focusable (T4). */
export function StatusLine({ projection }: { projection: Projection | undefined }) {
  const now = useNow(60_000);
  const status = projection?.status;
  const sync = projection?.nextSync;
  const lanes = projection?.lanes;
  const target = projection?.target;
  if (!status && !sync && !lanes && !target) return null;
  const syncAt = sync?.at ? dayClock(sync.at) : "not read";
  const lanesWord = !lanes
    ? ""
    : !lanes.borrows
      ? "no lanes, nothing deploys"
      : lanes.cap === null
        ? `${lanes.busy} busy, unpaced`
        : `${lanes.busy} of ${lanes.cap} busy`;
  return (
    <div className="rollout-status" data-state={status?.state}>
      <h2>
        {status && (
          <span className="rollout-state">
            <i aria-hidden="true" />
            {STATE_WORD[status.state]}
          </span>
        )}
        {status?.since && (
          <span className="rollout-length" title={status.last}>
            {status.state === "current"
              ? `since ${dayClock(status.since)}`
              : length(status.since, now)}
          </span>
        )}
        {status?.state === "not-read" && (
          <a
            className="rollout-evidence"
            href={routeHash({ kind: "evidence" })}
            onClick={(event) => {
              event.preventDefault();
              openEvidence({ kind: "item", id: "rollout" });
            }}
          >
            Evidence ›
          </a>
        )}
        <span className="rollout-facts">
          {sync && (
            <span
              className="rollout-fact"
              role="note"
              data-fact="sync"
              data-hot={sync.hot || undefined}
              // biome-ignore lint/a11y/noNoninteractiveTabindex: the fact's words show on focus as on hover
              tabIndex={0}
              title={sync.reason}
              aria-label={`Next sync ${syncAt}. ${sync.reason}`}
            >
              <Octicon name="clock" size={13} />
              {syncAt}
            </span>
          )}
          {lanes && (
            <span
              className="rollout-fact"
              role="note"
              data-fact="lanes"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: the fact's words show on focus as on hover
              tabIndex={0}
              title={`Lanes: ${lanesWord}`}
              aria-label={`Lanes: ${lanesWord}`}
            >
              {lanes.borrows && lanes.cap !== null ? (
                <span className="rollout-pips" aria-hidden="true">
                  {Array.from({ length: Math.min(lanes.cap, PIPS) }, (_, at) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: a pip is its lane's place in the cap
                    <i key={at} data-on={at < lanes.busy || undefined} />
                  ))}
                </span>
              ) : (
                <span className="rollout-pips" data-none aria-hidden="true">
                  <i />
                </span>
              )}
              {!lanes.borrows
                ? "no lanes"
                : lanes.cap === null
                  ? `${lanes.busy} busy`
                  : `${lanes.busy}/${lanes.cap}`}
            </span>
          )}
          {target && (
            <span
              className="rollout-fact"
              role="note"
              data-fact="target"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: the fact's words show on focus as on hover
              tabIndex={0}
              title={`The rollout's target: the newest commit that reaches forks, ${target.sha.slice(0, 7)}`}
              aria-label={`Target ${target.label}`}
            >
              <Octicon name="goal" size={13} />
              {target.label}
            </span>
          )}
        </span>
      </h2>
    </div>
  );
}

/** A stage's count is a floor while core could not read some forks; Not read's own count is exact. */
const partial = (stage: Stage, move: Projection["move"] | undefined, forks: readonly Fork[]) =>
  stage !== "Not read" && (move ? move.atLeast : forks.some((fork) => fork.stage === "Not read"));

function Count({ n, atLeast }: { n: number; atLeast: boolean }) {
  if (!atLeast) return <span className="rollout-count">{n}</span>;
  return (
    <span className="rollout-count" title={`At least ${n}`}>
      <span aria-hidden="true">{n}+</span>
      <span className="visually-hidden">at least {n}</span>
    </span>
  );
}

const jump = (stage: Stage) => {
  const section = document.getElementById(sectionId(stage));
  const head = section?.querySelector<HTMLElement>("[data-head]") ?? section;
  head?.focus({ preventScroll: true });
  head?.scrollIntoView?.({ block: "nearest" });
};

/** Core's Current notes in the track's short words, in the order the tally lists them. */
const CURRENT_WORDS: Readonly<Record<string, string>> = Object.freeze({
  "green on main": "green on main",
  unvalidated: "no CI run",
  "template only ahead": "nothing to take",
});

/** The Current forks' notes as counts in short words, a zero count left out (T15). */
function currentTally(current: readonly Fork[]) {
  const counts = new Map<string, number>(Object.values(CURRENT_WORDS).map((word) => [word, 0]));
  for (const { note } of current) {
    if (!note) continue;
    const word = CURRENT_WORDS[note] ?? note;
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return [...counts]
    .filter(([, n]) => n > 0)
    .map(([word, n]) => `${n} ${word}`)
    .join(" · ");
}

/** One segmented track, a mark per fork, names on hover; a segment but Current jumps to its section (T5, T15). */
function Track({ forks, move }: { forks: readonly Fork[]; move: Projection["move"] | undefined }) {
  const segments = FLOW.flatMap((stage) => {
    const held = forks.filter((fork) => fork.stage === stage);
    return held.length ? [{ stage, held }] : [];
  });
  if (!segments.length) return null;
  return (
    <nav className="rollout-track" aria-label="Stages">
      {segments.map(({ stage, held }) => {
        const names = held.map(({ service }) => service).join(", ");
        const count = `${partial(stage, move, forks) ? "At least " : ""}${held.length} ${stage}`;
        const body = (
          <>
            <span className="rollout-seg-label">
              <b>
                {held.length}
                {partial(stage, move, forks) && "+"}
              </b>{" "}
              {stage}
            </span>
            <span className="rollout-seg-marks" aria-hidden="true">
              {held.map(({ service }) => (
                <i key={service} />
              ))}
            </span>
          </>
        );
        if (stage === "Current") {
          const tally = currentTally(held);
          return (
            <span
              key={stage}
              className="rollout-seg"
              data-stage={stage}
              role="note"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: the tally shows on focus as on hover
              tabIndex={0}
              style={{ flexGrow: held.length }}
              title={tally || `${stage}: ${names}`}
              aria-label={`${count}${tally ? `, ${tally}` : ""}: ${names}`}
            >
              {body}
            </span>
          );
        }
        return (
          <button
            key={stage}
            type="button"
            className="rollout-seg"
            data-stage={stage}
            data-move={held.some(({ service }) => move?.forks.includes(service)) || undefined}
            style={{ flexGrow: held.length }}
            title={`${stage}: ${names}`}
            aria-label={`${count}: ${names}`}
            onClick={() => jump(stage)}
          >
            {body}
          </button>
        );
      })}
    </nav>
  );
}

/** The move's headline, ending on its time in local hours when core gives one. */
const moveTitle = (move: NonNullable<Projection["move"]>) =>
  move.clock
    ? `${move.headline} ${move.clock.word} ${clockTime(move.clock.at, { hint: false })}`
    : move.headline;

/** The one move from core: headline, one muted line, links and Ask about this; no button before M4. */
function MoveCard({ move }: { move: NonNullable<Projection["move"]> }) {
  const marked = useOpenSelection();
  const selected = marked?.kind === "item" && marked.id === "rollout";
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    if (selected) card.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  const links = move.links ?? [];
  const title = moveTitle(move);
  const ask = useAskAbout({
    subject: "rollout",
    label: title,
    scope: "template",
    urls: links.map(({ url }) => url),
    origin: `Started from Template › ${title}`,
  });
  return (
    <section
      ref={card}
      className="card rollout-move"
      aria-label="Next move"
      data-item-id="rollout"
      data-next={move.next}
      data-selected={selected || undefined}
    >
      <h3>{plainTitle(title)}</h3>
      {move.line && <p>{plainTitle(move.line)}</p>}
      <div className="rollout-move-acts">
        {links.map((link) => (
          <LinkPill key={link.url} link={link} label={link.label} />
        ))}
        {move.next === "env" && (
          <a
            className="rollout-place"
            href={routeHash({ kind: "today", tab: "stack" })}
            onClick={(event) => {
              event.preventDefault();
              navigate({ kind: "today", tab: "stack" });
            }}
          >
            Open Stack ›
          </a>
        )}
        {ask && <AskAboutThis ask={ask} />}
      </div>
    </section>
  );
}

/** The changes past the oldest marker, newest first, with what each reaches (T10). */
function Changes({ changes }: { changes: NonNullable<Projection["changes"]> }) {
  return (
    <section className="rollout-changes" aria-label="What the forks take">
      <h3>What the forks take</h3>
      <div className="rollout-box">
        {changes.length === 0 && <p className="rollout-none">Nothing past the forks' markers</p>}
        {changes.map((change, index) => (
          <div className="rollout-change" data-sha={change.sha} key={change.sha ?? index}>
            <span className="rollout-step">
              {change.step}
              {change.target && <Mark icon="goal" tone="muted" word="The target" />}
            </span>
            <span className="rollout-change-title">
              {plainTitle(change.title)}
              {change.pr && (
                <a
                  href={change.pr.url}
                  onClick={(event) => {
                    event.preventDefault();
                    void window.spi?.openExternal(change.pr?.url ?? "");
                  }}
                >
                  #{change.pr.number}
                </a>
              )}
              {change.more && <small>{change.more}</small>}
            </span>
            <span className="rollout-reaches">
              {change.reaches.map(({ text, tone }) => (
                <span key={text} data-tone={tone}>
                  {text}
                </span>
              ))}
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

function rowContent(fork: Fork, snapshot: ViewSnapshot): OpenedContent {
  const run = snapshot.services
    ?.find((entry) => entry.service === fork.service)
    ?.runs.filter(({ workflow }) => workflow === "Sync Template")
    .sort((a, b) => b.time.localeCompare(a.time))[0];
  const delivery: Link | undefined = run && {
    kind: "run",
    label: "Sync Template run",
    url: run.url,
  };
  const verify = fork.stage === "Verify" ? fork.verify : undefined;
  const ci: Link | undefined = verify?.run
    ? { kind: "run", label: "CI run", url: verify.run }
    : undefined;
  const pr = verify ? undefined : fork.pr;
  const links = [pr, ci, delivery].filter((link): link is Link => link !== undefined);
  return {
    title: `${fork.service}: ${fork.stage}`,
    ...(verify?.state === "filtered" ? { effect: filteredWhy(verify.folders) } : {}),
    place: {
      label: `Template › ${fork.service}`,
      destination: { kind: "engineering-system" },
      selection: { kind: "rung", id: fork.service },
    },
    subject: { kind: "item", id: fork.member?.id ?? `rollout:${fork.service}` },
    scope: fork.service,
    ...(pr ? { primary: pr } : {}),
    links,
    ...(fork.member?.evidence.notRead.length ? { notRead: fork.member.evidence.notRead } : {}),
  };
}

/** The PR's body: author, branch, reviewers and checks, as the sweep read them. */
function PullBody({ fork, snapshot }: { fork: Fork; snapshot: ViewSnapshot }) {
  const number = Number(/#(\d+)/.exec(fork.pr?.label ?? "")?.[1]);
  const pull = snapshot.services
    ?.find((entry) => entry.service === fork.service)
    ?.work?.pulls.rows.find((row) => row.number === number);
  if (!pull) return null;
  const checks =
    pull.state === "open"
      ? `${pull.checks.state ?? "not read"} · ${pull.checks.passed} passed${pull.checks.failed.length ? ` · ${pull.checks.failed.join(", ")} failed` : ""}`
      : pull.state;
  const reviewers = pull.state === "open" ? pull.reviewers : undefined;
  return (
    <dl className="rollout-pull">
      <dt>Title</dt>
      <dd>{pull.title}</dd>
      {pull.author && (
        <>
          <dt>Author</dt>
          <dd>{pull.author}</dd>
        </>
      )}
      <dt>Branch</dt>
      <dd>
        <code>{pull.head}</code>
      </dd>
      {reviewers && (
        <>
          <dt>Reviewers</dt>
          <dd>{reviewers.length ? reviewers.join(", ") : "none requested"}</dd>
        </>
      )}
      <dt>Checks</dt>
      <dd>{checks}</dd>
    </dl>
  );
}

function ForkRow({ fork, snapshot }: { fork: Fork; snapshot: ViewSnapshot }) {
  const marked = useOpenSelection();
  const open = marked?.kind === "rung" && marked.id === fork.service;
  const head = useRef<HTMLButtonElement>(null);
  const pending = useForkPending(snapshot, fork.service, "github");
  const verify = fork.stage === "Verify" ? fork.verify : undefined;
  const checks = verify ? undefined : checksOf(fork.stage, fork.gates, fork.mainRun);
  const review = reviewOf(fork.stage, fork.gates);
  const merged = fork.stage === "Verify" ? fork.merged : undefined;
  const pr = merged
    ? { url: merged.url, number: merged.number }
    : !verify &&
      fork.pr && {
        url: fork.pr.url,
        number: /#(\d+)/.exec(fork.pr.label)?.[1] ?? "",
      };
  const verifyTag = verify && VERIFY_TAG[verify.state];
  const tag = verifyTag ? undefined : fork.tag;
  const unread = fork.stage === "Not read";
  return (
    <>
      <div
        className="rollout-row"
        data-fork={fork.service}
        data-stage={fork.stage}
        data-open={open || undefined}
        data-pending={pending.length > 0 || undefined}
      >
        <button
          ref={head}
          type="button"
          className="rollout-fork"
          data-rung={fork.service}
          aria-expanded={open}
          onClick={() => setOpenSelection(open ? null : { kind: "rung", id: fork.service })}
        >
          {fork.service}
        </button>
        <span className="rollout-pr">
          {pr ? (
            <a
              href={pr.url}
              data-merged={merged ? "" : undefined}
              title={merged ? `Merged #${merged.number}` : undefined}
              onClick={(event) => {
                event.preventDefault();
                void window.spi?.openExternal(pr.url);
              }}
            >
              #{pr.number}
            </a>
          ) : verify ? null : (
            <span title={unread ? "Not read" : "No PR yet"}>–</span>
          )}
        </span>
        <span>{checks && <Mark {...checks} />}</span>
        <span>{review && <Mark {...review} />}</span>
        <span>
          {fork.wave && !verify && (
            <span
              className="rollout-wave"
              data-after={fork.wave.after ? "" : undefined}
              title={fork.wave.after ?? `Wave ${fork.wave.n}`}
              role="img"
              aria-label={fork.wave.after ?? `Wave ${fork.wave.n}`}
            >
              {fork.wave.n}
            </span>
          )}
        </span>
        <span className="rollout-tag-slot">
          {unread ? (
            <a
              className="rollout-tag"
              href={routeHash({ kind: "evidence" })}
              onClick={(event) => {
                event.preventDefault();
                openEvidence({ kind: "item", id: fork.member?.id ?? "rollout" });
              }}
            >
              not read · Evidence ›
            </a>
          ) : verifyTag ? (
            <span
              className="rollout-tag"
              data-tone={verifyTag.tone}
              title={verify?.reason ?? verifyTag.title}
            >
              {verifyTag.text}
            </span>
          ) : (
            tag && (
              <span className="rollout-tag" data-off={tag.off || undefined} title={tag.reason}>
                {plainTitle(tag.text)}
              </span>
            )
          )}
          {fork.pr && <RequestOwner url={fork.pr.url} compact />}
          {pending.map(({ thread, request }) => (
            <button
              key={request.url}
              type="button"
              className="request-owner"
              data-state="pending"
              title={`${thread.thread.title ?? "Untitled thread"} opened #${request.requestNumber}`}
              onClick={() => navigate({ kind: "thread", id: thread.id })}
            >
              ✦ #{request.requestNumber}
            </button>
          ))}
        </span>
        <span className="rollout-age">
          {merged ? (
            <Ago age={merged.at} since={merged.at} />
          ) : (
            <Ago age={fork.member?.age} since={fork.member?.since} />
          )}
        </span>
      </div>
      {open && (
        <div className="rollout-body" data-open="">
          {fork.stage !== "Verify" && <PullBody fork={fork} snapshot={snapshot} />}
          <OpenedBody
            content={rowContent(fork, snapshot)}
            selection={{ kind: "rung", id: fork.service }}
            origin="today"
            onClose={() => {
              setOpenSelection(null);
              head.current?.focus();
            }}
          />
        </div>
      )}
    </>
  );
}

/** The forks sectioned by stage, Stopped and Not read first; Current forks sit on the track alone (T15). */
function ForksTable({
  forks,
  projection,
  snapshot,
}: {
  forks: readonly Fork[];
  projection: Projection | undefined;
  snapshot: ViewSnapshot;
}) {
  const allCurrent = forks.every(({ stage }) => stage === "Current");
  return (
    <section className="rollout-forks" aria-label="Forks">
      <h3>Forks</h3>
      <div className="rollout-box">
        {allCurrent && <p className="rollout-all-current">All forks current</p>}
        {TABLE.map((stage) => {
          const held = forks.filter((fork) => fork.stage === stage);
          if (!held.length) return null;
          const section = projection?.sections?.find((entry) => entry.stage === stage);
          const note = section?.note;
          return (
            <section key={stage} id={sectionId(stage)} aria-label={stage} data-stage={stage}>
              <h4 className="rollout-section" tabIndex={-1} data-head>
                <i aria-hidden="true" />
                <b>{stage}</b>
                <Count n={held.length} atLeast={partial(stage, projection?.move, forks)} />
                {note && (
                  <span className="rollout-section-note">
                    {section?.held && <Mark icon="pause" tone="muted" word="Held" />}
                    {note}
                  </span>
                )}
              </h4>
              {held.map((fork) => (
                <ForkRow key={fork.service} fork={fork} snapshot={snapshot} />
              ))}
            </section>
          );
        })}
      </div>
    </section>
  );
}

/** The rollout under the status line: the track, the move, what the forks take and the forks. */
export function Rollout({
  projection,
  snapshot,
}: {
  projection: Projection | undefined;
  snapshot: ViewSnapshot;
}) {
  const forks = rolloutForks(snapshot, projection);
  const marked = useOpenSelection();
  const focusing = marked?.kind === "rung" ? marked.id : undefined;
  const stage = forks.find(({ service }) => service === focusing)?.stage;
  useEffect(() => {
    if (!focusing || !stage) return;
    const button =
      stage === "Current"
        ? document.querySelector<HTMLElement>('.rollout-seg[data-stage="Current"]')
        : [...document.querySelectorAll<HTMLElement>(".rollout-fork")].find(
            ({ dataset }) => dataset.rung === focusing,
          );
    button?.focus({ preventScroll: true });
    button?.scrollIntoView?.({ block: "nearest" });
    if (stage === "Current") setOpenSelection(null);
  }, [focusing, stage]);
  return (
    <div className="rollout">
      <Track forks={forks} move={projection?.move} />
      {projection?.move && <MoveCard move={projection.move} />}
      {projection?.changes && <Changes changes={projection.changes} />}
      {forks.length > 0 && <ForksTable forks={forks} projection={projection} snapshot={snapshot} />}
    </div>
  );
}
