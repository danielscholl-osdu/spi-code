// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { PhaseReadResult, PhaseStartCard, PhaseWords } from "@spi-code/contracts";
import { type FocusEvent, useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { dayClock } from "../time.js";
import {
  type NewerCard,
  type PhaseCardAsk,
  type PhaseView,
  type PhaseWay,
  type RaisedPhaseCard,
  type StopCard,
  type StopWords,
  WAY_ROUTES,
} from "./phases.js";

type Phase = PhaseReadResult["phase"];
const NOT_READ = "not-read";
const CI_WAIT = {
  all: "Each batch waits for the one before it to pass CI on main.",
  some: "Each batch waits for the one before it to pass CI on main, or about 10 minutes where CI does not run for this change.",
  none: "CI on main does not run for this change, so each batch waits about 10 minutes after the one before it.",
};

const and = (names: readonly string[]) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

function label(card: PhaseStartCard, service: string) {
  const pr = card.kind === "merge" && card.targets.find((t) => t.service === service);
  return pr ? `${service} #${pr.number}` : service;
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The order line's second sentence onwards, from the host's reading of the live plan. */
export function orderLine(card: PhaseStartCard, order: PhaseWords["order"] | undefined) {
  if (!order || order === NOT_READ) return "The order was not read.";
  const after = order.after.map(({ service, after: before }) => `${service} after ${and(before)}`);
  const first = order.deploys ? order.first : undefined;
  const cap = order.deploys ? order.cap : null;
  const waiting = new Set([...order.after, ...order.outside].map(({ service }) => service));
  const rest = card.targets.filter(({ service }) => service !== first);
  const free = rest.filter(({ service }) => !waiting.has(service)).length;
  const restLast = cap === null && order.outside.length > 0;
  const pace =
    cap !== null
      ? `up to ${cap} at a time`
      : free === 0
        ? undefined
        : free === rest.length && !restLast
          ? "all at once"
          : "the rest at once";
  const parts = cap !== null ? [pace, ...after] : restLast ? after : [...after, pace];
  const body = parts.filter(Boolean).join(", ");
  let line = "";
  if (card.targets.length > 1 && (first || body)) {
    const lead = parts[0] === pace ? `${body[0]?.toUpperCase()}${body.slice(1)}` : body;
    line = first
      ? `${label(card, first)} first, alone.${body ? ` Then ${body}.` : ""}`
      : `${lead}.`;
  }
  const blockers = [...new Set(order.outside.flatMap(({ after: before }) => before))];
  const outside = blockers.map((blocker) => {
    const held = order.outside.filter(({ after: before }) => before.includes(blocker));
    const who =
      held.length === card.targets.length && held.length > 1
        ? "Each waits"
        : `${and(held.map(({ service }) => label(card, service)))} ${held.length > 1 ? "wait" : "waits"}`;
    return `${who} for ${blocker}, which is not in this ${card.kind === "merge" ? "merge" : "delivery"}.`;
  });
  const tail = restLast && pace ? `${pace[0]?.toUpperCase()}${pace.slice(1)}.` : "";
  return [line, ...outside, tail].filter(Boolean).join(" ");
}

/** What the next scheduled sync does to a phase that has not finished by then. */
function timeLine(card: PhaseStartCard, words: PhaseWords | undefined) {
  const sync = words?.sync ?? NOT_READ;
  const merging = card.kind === "merge";
  let syncLine = "";
  if (sync === NOT_READ) syncLine = "When the scheduled sync runs was not read.";
  else if (sync !== "none") {
    const at = dayClock(sync.at);
    const quiet = dayClock(sync.quietFrom);
    const from = quiet.slice(0, 3) === at.slice(0, 3) ? quiet.slice(-5) : quiet;
    syncLine = `The scheduled sync runs ${at}. Nothing is ${merging ? "merged" : "sent"} from ${from} until its runs have ended, and ${merging ? "a pull request it rebuilds leaves this merge" : "a fork without a pull request by then gets one from the sync"}.`;
  }
  return [syncLine, "Runs while SPI Code is open and awake."].filter(Boolean).join(" ");
}

function countLine(words: PhaseWords | undefined) {
  if (!words || words.now === NOT_READ || words.wait === NOT_READ)
    return "How many go now was not read.";
  const wait =
    words.wait === 0
      ? "none wait"
      : words.wait === 1
        ? "1 waits its turn"
        : `${words.wait} wait their turn`;
  return `${words.now} now, ${wait}.`;
}

function StartCard({
  card,
  words,
  view,
  onDecide,
}: {
  card: PhaseStartCard;
  words: PhaseWords | undefined;
  view: PhaseView;
  onDecide(
    phaseId: string,
    decision: "approve" | "decline",
    confirmation?: string,
    revision?: string,
  ): void;
}) {
  const [typed, setTyped] = useState("");
  const field = useId();
  const why = useId();
  const c = card.commit.label;
  const merge = card.kind === "merge";
  const n = card.targets.length;
  const sending = view.sending !== undefined;
  const confirmed = !merge || typed === card.confirmation;
  const leftOut =
    words?.leftOut ?? card.leftOut.map(({ service }) => ({ service, reason: "why was not read" }));
  const title = merge ? `Start merging ${c}` : `Start delivery of ${c}`;
  const approve = () => {
    if (confirmed && !sending) onDecide(card.id, "approve", merge ? typed : "", words?.revision);
  };
  const approveButton = useRef<HTMLButtonElement | null>(null);
  const refocus = useRef(false);
  const holdApprove = useCallback((button: HTMLButtonElement | null) => {
    if (button) {
      if (refocus.current) button.focus();
      refocus.current = false;
    } else refocus.current = document.activeElement === approveButton.current;
    approveButton.current = button;
  }, []);
  return (
    <div className="thread-card-pending phase-card" data-phase-card={card.kind}>
      <p className="thread-card-head">
        <span className="thread-card-title" tabIndex={-1}>
          {title}
        </span>
        <span className="thread-card-state">Needs you</span>
      </p>
      <p className="thread-card-line">
        {[
          merge
            ? `Merge ${count(n, "pull request")}.`
            : `Open a pull request on ${count(n, "fork")} with Sync Template.`,
          orderLine(card, words?.order),
        ]
          .filter(Boolean)
          .join(" ")}
      </p>
      <p className="thread-card-binds">
        {card.targets.map((t) => label(card, t.service)).join(", ")}.
      </p>
      {leftOut.map(({ service, reason }) => (
        <p key={service} className="thread-card-binds phase-left-out">
          Left out: {service}, {reason}.
        </p>
      ))}
      {!merge && <p className="thread-card-line">{countLine(words)}</p>}
      <p className="thread-card-line">
        {merge
          ? `Each is merged only at the head that was approved, with its checks passed. ${CI_WAIT[words?.ci ?? "all"]} Stops at a failure. Never approves. A pull request approved later is not in this merge.`
          : `Each send first checks that osdu-spi main is still ${c}. Opens them in batches. Does not merge. Skips a fork that already has a pull request on ${c}. Stops at a failure or a newer commit.`}
      </p>
      <p className="thread-card-line">{timeLine(card, words)}</p>
      {merge && (
        <p className="phase-confirm">
          <label htmlFor={field} id={why}>
            Type {card.confirmation} to confirm
          </label>
          <input
            id={field}
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.repeat) approve();
            }}
          />
        </p>
      )}
      {view.refused && (
        <p className="thread-card-refusal" role="status">
          {view.refused}
        </p>
      )}
      <div className="thread-card-actions">
        <button
          type="button"
          aria-label={`Decline ${title}`}
          disabled={sending}
          onClick={() => onDecide(card.id, "decline")}
        >
          Decline
        </button>
        <button
          key={`${card.id} ${words?.revision} ${confirmed && !sending}`}
          ref={holdApprove}
          type="button"
          className="thread-card-approve"
          aria-label={`Approve ${title}`}
          aria-disabled={!confirmed || sending}
          aria-describedby={confirmed ? undefined : why}
          onKeyDown={(event) => {
            if ((event.key === "Enter" || event.key === " ") && event.repeat)
              event.preventDefault();
          }}
          onClick={(event) => {
            if (event.detail < 2) approve();
          }}
        >
          Approve
        </button>
      </div>
    </div>
  );
}

const LEDGER: Record<Phase["targets"][number]["state"], string> = {
  pending: "waiting its turn",
  sending: "sending",
  sent: "sent",
  applied: "sent, seen on GitHub",
  unknown: "sent, result not read",
  failed: "failed",
  "left-out": "left out",
};

function LedgerCard({ phase }: { phase: Phase }) {
  const { card } = phase;
  const c = card.commit.label;
  const merge = card.kind === "merge";
  return (
    <div className="thread-card phase-card" data-state="approved" data-phase-card="ledger">
      <p className="thread-card-head">
        <span className="thread-card-title" tabIndex={-1}>
          {merge ? `Start merging ${c}` : `Start delivery of ${c}`}
        </span>
        <span className="thread-card-state">
          {phase.state === "paused" ? "Paused" : "Approved"}
        </span>
      </p>
      <ul className="phase-ledger" aria-label="Each fork">
        {phase.targets.map(({ service, state, reason }) => (
          <li key={service}>
            {label(card, service)}: {merge && state === "applied" ? "merged" : LEDGER[state]}
            {typeof reason === "string" ? `, ${reason}` : ""}
          </li>
        ))}
      </ul>
    </div>
  );
}

const STOP_TITLE: Record<StopCard["stop"]["code"], string> = {
  "main-failed": "failed CI on main",
  "pr-failed": "checks failed",
  "step-limit": "",
  "send-unknown": "send not confirmed",
  "local-refusal": "",
};
const STEP: Record<Extract<StopCard["stop"], { code: "step-limit" }>["step"], string> = {
  sync: "sync past its limit",
  checks: "checks past their limit",
  main: "CI on main past its limit",
  read: "read past its limit",
  reverted: "reverted",
  binding: "send check past its limit",
};

function Ways<W extends PhaseWay>({
  ways,
  order,
  label: name,
  consequence,
  ask,
  onWay,
}: {
  ways: readonly W[];
  order: readonly W[];
  label(way: W): string;
  consequence(way: W): string;
  ask: PhaseCardAsk | undefined;
  onWay(way: W): void;
}) {
  const id = useId();
  return (
    <>
      {ask?.state === "refused" && (
        <p className="thread-card-refusal" role="status">
          {ask.reason}
        </p>
      )}
      <ul className="phase-ways">
        {order
          .filter((way) => ways.includes(way))
          .map((way) => (
            <li key={way}>
              <button
                type="button"
                aria-describedby={`${id}-${way}`}
                disabled={ask?.state === "deciding" || !WAY_ROUTES[way]}
                onClick={() => onWay(way)}
              >
                {name(way)}
              </button>
              <span id={`${id}-${way}`}>{consequence(way)}</span>
            </li>
          ))}
      </ul>
    </>
  );
}

function Link({
  url,
  repo,
  text,
  onOpen,
}: {
  url?: string | undefined;
  repo: string;
  text: string;
  onOpen(url: string): void;
}) {
  const parsed = url && URL.canParse(url) ? new URL(url) : undefined;
  const prefix = `/${repo.toLowerCase()}/`;
  if (
    parsed?.origin !== "https://github.com" ||
    parsed.username ||
    parsed.password ||
    !parsed.pathname.toLowerCase().startsWith(prefix) ||
    !/^(?:pull\/\d+|actions\/runs\/\d+(?:\/job\/\d+)?)\/?$/u.test(
      parsed.pathname.slice(prefix.length),
    )
  )
    return null;
  return (
    <button type="button" className="thread-card-link" onClick={() => onOpen(parsed.href)}>
      {text} ↗
    </button>
  );
}

function StopCardView({
  card,
  kind,
  words,
  ask,
  onWay,
  onOpenLink,
}: {
  card: StopCard;
  kind: PhaseStartCard["kind"] | undefined;
  words: StopWords | undefined;
  ask: PhaseCardAsk | undefined;
  onWay(way: PhaseWay): void;
  onOpenLink(url: string): void;
}) {
  const { stop } = card;
  const svc = stop.service;
  const c = card.commit.label;
  const title =
    stop.code === "local-refusal"
      ? stop.reason
      : `${svc} ${stop.code === "step-limit" ? STEP[stop.step] : STOP_TITLE[stop.code]}`;
  const red = stop.code === "main-failed" || stop.code === "pr-failed";
  const merging = (card.phaseKind ?? kind) === "merge";
  const failedJob = [card.failedJob, card.failedStep, card.failureReason]
    .filter(Boolean)
    .join(", ");
  const waiting =
    !words || words.waiting === NOT_READ
      ? "How many wait was not read."
      : words.waiting === 0
        ? ""
        : words.waiting === 1
          ? `1 ${merging ? "approved pull request waits" : "fork waits for its pull request"}.`
          : `${words.waiting} ${merging ? "approved pull requests wait" : "forks wait for their pull request"}.`;
  const others =
    !words || words.others === NOT_READ || words.others === 0
      ? ""
      : words.others === 1
        ? `The other one ${merging ? "is merged" : "gets its pull request"} in its turn.`
        : `The other ${words.others} ${merging ? "are merged" : "get their pull request"} in their turn.`;
  const after =
    !words || words.after === NOT_READ || words.after.length === 0
      ? ""
      : `${and([...words.after])} ${words.after.length > 1 ? "are" : "is"} not ${merging ? "merged" : "sent"}, because ${words.after.length > 1 ? "they wait" : "it waits"} for ${svc}.`;
  const consequence = (way: PhaseWay) =>
    way === "keep-waiting"
      ? stop.code === "local-refusal"
        ? "Checks whether sending can go on at the next read."
        : "Sets a new limit of the same length. You can choose it again."
      : way === "read-again"
        ? "Reads GitHub once more for this send. It is never sent again."
        : way === "hold"
          ? [
              others,
              after,
              `${svc} stays ${red ? "red" : "held"} until it is green on ${c} or a newer commit takes over.`,
            ]
              .filter(Boolean)
              .join(" ")
          : `Nothing more is sent. Open pull requests stay open on GitHub.${card.revertUrl ? ` To undo ${svc}, use Revert on GitHub.` : ""}`;
  return (
    <div
      className="thread-card-pending phase-card"
      data-phase-card="stop"
      data-red={red || undefined}
    >
      <p className="thread-card-head">
        <span className="thread-card-title" tabIndex={-1}>
          {title}
        </span>
        <span className="phase-links">
          <Link url={stop.url} repo={stop.repo} text="CI run" onOpen={onOpenLink} />
          <Link url={card.rerunUrl} repo={stop.repo} text="Re-run on GitHub" onOpen={onOpenLink} />
          <Link url={card.revertUrl} repo={stop.repo} text="Revert on GitHub" onOpen={onOpenLink} />
        </span>
        <span className="thread-card-state">Needs you</span>
      </p>
      <p className="thread-card-line">
        {failedJob ? `Failed job: ${failedJob.replace(/\.+$/u, "")}. ` : ""}
        {stop.code === "step-limit" &&
          (stop.step === "binding"
            ? "GitHub could not finish checking whether this send can go ahead. "
            : stop.fact
              ? `${stop.fact} `
              : "")}
        Nothing more is sent. {waiting}
      </p>
      {merging && stop.code === "main-failed" && (
        <p className="thread-card-line">
          If a re-run of this merge commit passes on GitHub, the stop clears and merging carries on.
        </p>
      )}
      <Ways
        ways={card.ways}
        order={["keep-waiting", "read-again", "hold", "end"]}
        label={(way) =>
          way === "keep-waiting"
            ? "Keep waiting"
            : way === "read-again"
              ? "Read again"
              : way === "hold"
                ? `Hold ${svc}, carry on`
                : "End rollout"
        }
        consequence={consequence}
        ask={ask}
        onWay={onWay}
      />
    </div>
  );
}

function NewerCardView({
  card,
  sync,
  openPrs,
  ask,
  onWay,
}: {
  card: NewerCard;
  sync: PhaseWords["sync"] | undefined;
  openPrs: number | "not-read" | undefined;
  ask: PhaseCardAsk | undefined;
  onWay(way: PhaseWay): void;
}) {
  const c = card.commit.label;
  const n = card.newer.label;
  const syncLine =
    !sync || sync === NOT_READ
      ? " When the scheduled sync runs was not read."
      : sync === "none"
        ? ""
        : ` The scheduled sync at ${dayClock(sync.at)} rebuilds every open pull request on ${n}, which dismisses its approval.`;
  const prs =
    openPrs === undefined || openPrs === NOT_READ
      ? "How many open pull requests need delivery onto it was not read."
      : `${count(openPrs, "open pull request")} ${openPrs === 1 ? "needs" : "need"} delivery onto ${n} and your review again.`;
  return (
    <div className="thread-card-pending phase-card" data-phase-card="newer-commit">
      <p className="thread-card-head">
        <span className="thread-card-title" tabIndex={-1}>
          A newer template commit, {n}, is on osdu-spi
        </span>
        <span className="thread-card-state">Needs you</span>
      </p>
      <p className="thread-card-line">
        Nothing more is sent. Your start cards cover {c} only.{syncLine}
      </p>
      <Ways
        ways={card.ways}
        order={["move-to", "finish-first", "end"]}
        label={(way) =>
          way === "move-to"
            ? `Move to ${n}`
            : way === "finish-first"
              ? `Finish ${c} first`
              : "End rollout"
        }
        consequence={(way) =>
          way === "move-to"
            ? `Ends this rollout as Superseded and opens the plan for ${n}. Nothing is sent until you start that one. ${prs}`
            : way === "finish-first"
              ? `Merges only the pull requests your Start merging already covers that carry ${c}. Nothing more is delivered, since a send can no longer build on ${c}. ${n} waits until this is done.`
              : "Nothing more is sent. Open pull requests stay open on GitHub."
        }
        ask={ask}
        onWay={onWay}
      />
    </div>
  );
}

/** A rollout thread's phase cards, decided only here in its composer strip (AU-10). */
export function PhaseStrip({
  view,
  raised,
  asks,
  onDecide,
  onWay,
  onOpenLink,
}: {
  view: PhaseView | undefined;
  raised: readonly RaisedPhaseCard[];
  asks: Readonly<Record<string, PhaseCardAsk>>;
  onDecide(
    phaseId: string,
    decision: "approve" | "decline",
    confirmation?: string,
    revision?: string,
  ): void;
  onWay(card: StopCard | NewerCard, way: PhaseWay): void;
  onOpenLink(url: string): void;
}) {
  const strip = useRef<HTMLElement>(null);
  const focused = useRef<HTMLElement | null>(null);
  const sending = view?.sending !== undefined;
  useLayoutEffect(() => {
    const was = focused.current;
    if (!was || was.isConnected) return;
    const lost = !document.activeElement || document.activeElement === document.body;
    const card =
      strip.current?.querySelector<HTMLElement>(".phase-confirm input") ??
      strip.current?.querySelector<HTMLElement>(".phase-card .thread-card-title");
    if (lost && !card && sending) return;
    focused.current = null;
    if (lost)
      (
        card ?? document.querySelector<HTMLElement>('textarea[aria-label="Message Copilot"]')
      )?.focus();
  });
  const phase = view?.read?.phase;
  const live = phase && ["not-approved", "active", "paused"].includes(phase.state);
  if (!live && raised.length === 0 && !view?.notice && !view?.said) return null;
  return (
    <section
      ref={strip}
      className="thread-card-strip"
      aria-label="Rollout cards"
      onFocus={(event: FocusEvent<HTMLElement>) => {
        focused.current = event.target;
      }}
    >
      {view?.said && (
        <p className="visually-hidden" role="status">
          {view.said}
        </p>
      )}
      {view?.notice && (
        <p className="thread-card-refusal phase-notice" role="status">
          {view.notice}
        </p>
      )}
      {raised.map(({ card, stop, openPrs }) =>
        card.kind === "stop" ? (
          <StopCardView
            key={card.id}
            card={card}
            kind={phase?.card.kind}
            words={stop}
            ask={asks[card.id]}
            onWay={(way) => onWay(card, way)}
            onOpenLink={onOpenLink}
          />
        ) : (
          <NewerCardView
            key={card.id}
            card={card}
            sync={view?.read?.words?.sync}
            openPrs={openPrs}
            ask={asks[card.id]}
            onWay={(way) => onWay(card, way)}
          />
        ),
      )}
      {phase && view && phase.state === "not-approved" ? (
        <StartCard
          key={phase.card.id}
          card={phase.card}
          words={view.read?.words}
          view={view}
          onDecide={onDecide}
        />
      ) : live && phase ? (
        <LedgerCard phase={phase} />
      ) : null}
    </section>
  );
}
