// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useId, useState } from "react";
import { navigate } from "../../app/navigation.js";
import { isReachable, useRegistry } from "../../app/routes.js";
import { Icon } from "../../components/icons/Icon.js";
import { LANDS_IN_LABELS } from "../../threads/LandsInChip.js";
import { requestState } from "../../threads/request-ownership.js";
import { askIn } from "../../threads/start.js";
import { statusWord } from "../../threads/status.js";
import { NEW_THREAD, type ThreadSummary } from "../../threads/store.js";
import { GapMark } from "../today/marks.js";
import { PlaceLink, Relative, Row, Section, Status } from "../today/parts.js";
import type { ServiceTab, TabProps } from "./tabs.js";
import "../../threads/scope-threads.css";
import "../upstream/upstream.css";

const threadsIn = (threads: TabProps["threads"], id: string, word: string): number =>
  (threads ?? []).filter(({ thread, status }) => thread.scope === id && status === word).length;

export const waitingThreads = (threads: TabProps["threads"], id: string): number =>
  threadsIn(threads, id, "Waiting on you");

const SECTIONS = [
  { id: "waiting", label: "To do", status: "Waiting on you", tone: "warn" },
  { id: "moving", label: "Working", status: "Working", tone: "work" },
  { id: "can-wait", label: "Open", status: "Open", tone: undefined },
] as const;

/** Where the thread lands; one from before that was recorded changes nothing. */
function landsIn({ thread: { landsIn } }: ThreadSummary): string {
  if (!landsIn || landsIn.target === "asking") return "Asking";
  if (landsIn.target !== "request") return LANDS_IN_LABELS[landsIn.target];
  const kind = landsIn.forge === "github" ? "Pull request" : "Merge request";
  return `${kind} #${landsIn.requestNumber}`;
}

const titleOf = ({ thread }: ThreadSummary) => thread.title ?? "Untitled thread";

const Open = ({ thread }: { thread: ThreadSummary }) => (
  <PlaceLink label="Thread" onOpen={() => navigate({ kind: "thread", id: thread.id })} />
);
const Age = ({ thread }: { thread: ThreadSummary }) => <Relative at={thread.updatedAt} />;

/** The settled threads as one row that opens to each. */
function Settled({ threads, head }: { threads: readonly ThreadSummary[]; head: boolean }) {
  const [open, setOpen] = useState(false);
  const body = useId();
  const [newest, ...more] = threads;
  if (!newest) return null;
  return (
    <Section id="history" label="Settled" head={head}>
      <Row
        data={{ "data-thread-fold": "", "data-open": open ? "" : undefined }}
        icon="messageCircle"
        strong
        where={`${threads.length} ${more.length ? "threads" : "thread"}`}
        what={
          <button
            type="button"
            className="yours-head-button"
            aria-expanded={open}
            {...(open ? { "aria-controls": body } : {})}
            onClick={() => setOpen(!open)}
          >
            <span className="yours-chevron">
              <Icon name="chevR" size={13} stroke={2.25} />
            </span>
            {titleOf(newest)}
          </button>
        }
        detail={more.length > 0 && `and ${more.length} more`}
        when={<Age thread={newest} />}
      />
      {open && (
        <div className="upstream-opened" id={body}>
          {threads.map((thread) => (
            <div key={thread.id} className="upstream-item" data-service-thread={thread.id}>
              <span>
                <Open thread={thread} />
              </span>
              <span className="upstream-item-title">{titleOf(thread)}</span>
              <span className="yours-when">
                <Age thread={thread} />
              </span>
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}

/** The fork's threads, each in one section, the newest first, then New thread. */
function Threads({ id, snapshot, threads = null }: TabProps) {
  const startable = isReachable({ kind: "thread", id: NEW_THREAD }, useRegistry());
  const mine = (threads ?? [])
    .filter(({ thread, status }) => thread.scope === id && status !== "Can't be read")
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  const shown = SECTIONS.map((section) => ({
    ...section,
    rows: mine.filter(({ status }) => status === section.status),
  })).filter(({ rows }) => rows.length > 0);
  return (
    <div className="service-overview service-threads">
      {threads !== null && mine.length === 0 && <p className="service-none">No threads in {id}.</p>}
      <div className="today-table">
        {threads === null && (
          <div className="yours-section" data-section="threads">
            <div className="yours-head">
              <h2>
                <GapMark what={`${id}'s threads`} />
                Threads not read
              </h2>
            </div>
          </div>
        )}
        {shown.map(({ id: section, label, tone, rows }, at) => (
          <Section
            key={section}
            id={section}
            label={label}
            head={at === 0}
            live={section === "moving"}
          >
            {rows.map((thread) => {
              const said =
                thread.status === "Open" && requestState(threads, thread, snapshot) === "pending"
                  ? "pending"
                  : statusWord(thread);
              return (
                <Row
                  key={thread.id}
                  data={{ "data-service-thread": thread.id }}
                  icon="messageCircle"
                  tone={tone}
                  strong
                  where={landsIn(thread)}
                  what={titleOf(thread)}
                  {...(said ? { status: <Status pairs={[{ n: 1, word: said }]} /> } : {})}
                  open={<Open thread={thread} />}
                  when={<Age thread={thread} />}
                />
              );
            })}
          </Section>
        ))}
        <Settled threads={mine.filter(({ status }) => status === "Settled")} head={!shown.length} />
      </div>
      {startable && (
        <button type="button" className="scope-threads-new" onClick={() => askIn(id)}>
          <Icon name="squarePen" size={14} />
          New thread
        </button>
      )}
    </div>
  );
}

/** The service's threads; its chip is those Waiting on you in amber, else those Working in grey. */
export const THREADS_TAB: ServiceTab = {
  id: "threads",
  label: "Threads",
  figures: ({ id, threads }) => {
    const waiting = waitingThreads(threads, id);
    const working = threadsIn(threads, id, "Working");
    return {
      chips: waiting
        ? [{ tone: "warn", figure: `${waiting}`, word: "waiting", bare: true }]
        : working
          ? [{ figure: `${working}`, word: "working", bare: true }]
          : [],
      partial: !threads,
    };
  },
  Panel: Threads,
};
