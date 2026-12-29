// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type {
  Link,
  TodayMember,
  UpstreamCard,
  UpstreamGap,
  UpstreamGroup,
  UpstreamLens,
  UpstreamRow,
  ViewSnapshot,
} from "@spi-code/contracts";
import { useEffect, useId, useRef } from "react";
import type { OpenSelection } from "../../app/navigation.js";
import { treeServices } from "../../app/queue.js";
import { useNow } from "../../components/evidence/useNow.js";
import { Icon } from "../../components/icons/Icon.js";
import { LinkPill, linkPillText } from "../../components/kit/LinkPill.js";
import { AskAboutThis, useAskAbout } from "../../threads/AskAboutThis.js";
import { type AskTarget, threadStore } from "../../threads/store.js";
import { clockTime, dayClock, monthDay } from "../../time.js";
import { type CardLine, RowCard } from "../today/Card.js";
import { CALM, CALM_PARTIAL, Calm } from "../today/calm.js";
import { isNew } from "../today/fresh.js";
import { GapMark } from "../today/marks.js";
import {
  Ago,
  Due,
  ForkName,
  Names,
  NewDot,
  Relative,
  Row,
  relative,
  Section,
  StateChip,
  Status,
} from "../today/parts.js";
import { upstreamAskTarget } from "./ask.js";
import { figureText, gapSelection, gapText, itemLinkText, opens, shown } from "./words.js";

const WINDOWS = { "24h": "The last 24 hours", "14d": "The last 14 days" } as const;

/** The span a section covers, beside its heading. */
export function Window({ length, words }: { length: string; words: string }) {
  return (
    <span
      className="yours-window today-tipped"
      role="note"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the window's words show on focus as on hover
      tabIndex={0}
      aria-label={`${length}. ${words}`}
      data-tip={words}
    >
      <Icon name="clock" size={13} />
      {length}
    </span>
  );
}

/** When the next sync runs, or when it was due while it has not run yet. */
function NextSync({ at }: { at: string }) {
  const now = useNow(60_000);
  return (
    <time dateTime={at} title={dayClock(at)}>
      <Icon name="clock" size={13} />
      {Date.parse(at) > now ? relative(at, now) : `due ${clockTime(at, { now, hint: false })}`}
    </time>
  );
}

const HEADS: Readonly<Record<UpstreamCard["tone"], Pick<CardLine, "what" | "note">>> = {
  ok: { what: "Last synced", note: "Last run" },
  warn: { what: "Not read", note: "Last run" },
  work: { note: "Run" },
};

/** The forks a count stands for, by name, under the pill that counts them. */
function ForksCard({
  card: { tone, lines },
  count,
  name,
  services,
}: {
  card: UpstreamCard;
  count: string;
  name: string;
  services: ReadonlySet<string>;
}) {
  const now = useNow(60_000);
  const head = { key: "head", name: "Fork", links: [], ...HEADS[tone], data: { "data-head": "" } };
  const forks = lines.map(({ fork, notRead, syncedAt, run, at }) => ({
    key: fork,
    fork,
    links: [],
    what: notRead ?? (syncedAt && monthDay(syncedAt, now)),
    note: run && <ItemLink link={run} text={`${at ? relative(at, now) : linkPillText(run)} ↗`} />,
  }));
  return (
    <RowCard
      trigger={count}
      name={name}
      pill
      tone={tone}
      above="room"
      services={services}
      groups={[{ lines: [head, ...forks] }]}
    />
  );
}

const Gaps = ({ gaps }: { gaps: readonly UpstreamGap[] | undefined }) =>
  gaps?.length ? <GapMark what={gapText(gaps)} selection={gapSelection(gaps) ?? null} /> : null;

/** A row's state as one weighted word, or its counted pairs, with its not-read mark after the first. */
function RowStatus({ status, gaps }: Pick<UpstreamRow, "status" | "gaps">) {
  const [first] = status;
  return first?.chip ? (
    <>
      <StateChip tone={first.chip}>{first.word}</StateChip>
      <Gaps gaps={gaps} />
    </>
  ) : (
    <Status
      pairs={status.map(({ count, word, tone, title }) => ({
        n: shown(count),
        word,
        tone,
        title,
      }))}
      gap={gaps?.length ? gapText(gaps) : undefined}
      selection={gapSelection(gaps)}
    />
  );
}

function When({ row }: { row: UpstreamRow }) {
  if (row.deadline)
    return (
      <Due
        at={row.deadline.at}
        reason={row.deadline.reason}
        tone={row.tone === "bad" ? "bad" : "warn"}
        age={row.age}
        since={row.at}
      />
    );
  return row.at ? <Relative at={row.at} /> : <Ago age={row.age} />;
}

export function ItemLink({ link, text }: { link: Link; text?: string }) {
  return (
    <a
      className="upstream-item-link"
      {...(text === undefined && link.short ? { "aria-label": link.label } : {})}
      href={link.url}
      title={`${linkPillText(link)}\n${link.url}`}
      onClick={(event) => {
        event.preventDefault();
        void window.spi?.openExternal(link.url);
      }}
    >
      {text ?? `${link.short ?? itemLinkText(link)} ↗`}
    </a>
  );
}

/** One change a line; a row's only change does not say again what the row says. */
export function Group({ group, what }: { group: UpstreamGroup; what: string }) {
  const [only, ...others] = group.items;
  const solo = !group.label && others.length === 0 && only?.title === what;
  return (
    <>
      {group.label && (
        <h3 data-tone={group.tone}>
          <i aria-hidden="true" />
          {group.label} {group.count && <b>{shown(group.count)}</b>}
        </h3>
      )}
      {group.items.map(({ id, lead, link, title, detail, at }) => (
        <div key={id} className="upstream-item">
          <span>{lead ?? (link && <ItemLink link={link} />)}</span>
          <span className="upstream-item-title" data-solo={solo || undefined}>
            {!solo && (lead && link ? <ItemLink link={link} text={title} /> : title)}
            {detail && <small>{detail}</small>}
          </span>
          <span className="yours-when">{at && !solo && <Relative at={at} />}</span>
        </div>
      ))}
    </>
  );
}

function Opened({
  id,
  row,
  what,
  snapshot,
}: {
  id: string;
  row: UpstreamRow;
  what: string;
  snapshot: ViewSnapshot;
}) {
  const ask = useAskAbout(upstreamAskTarget(snapshot, row.id));
  const targetKey = ask && JSON.stringify(ask.target);
  useEffect(() => {
    if (!targetKey) return;
    const registered: AskTarget = JSON.parse(targetKey);
    threadStore.getState().setTarget(registered);
    return () => {
      const { target, setTarget } = threadStore.getState();
      if (target === registered) setTarget(null);
    };
  }, [targetKey]);
  return (
    <div className="upstream-opened" id={id}>
      {row.groups?.map((group) => (
        <Group key={group.id} group={group} what={what} />
      ))}
      {row.rest && (
        <div className="upstream-item upstream-item--rest">
          <span>Backlog</span>
          <span>{row.rest}</span>
        </div>
      )}
      {(!!row.also?.length || ask) && (
        <div className="upstream-also">
          {row.also?.map((link) => (
            <LinkPill key={link.url} link={link} />
          ))}
          {ask && <AskAboutThis ask={ask} />}
        </div>
      )}
    </div>
  );
}

function StageRow({
  row,
  snapshot,
  members,
  services,
  newFrom,
  expanded,
  onToggle,
}: {
  row: UpstreamRow;
  snapshot: ViewSnapshot;
  members: ReadonlyMap<string, TodayMember>;
  services: ReadonlySet<string>;
  newFrom: string | undefined;
  expanded: boolean;
  onToggle(): void;
}) {
  const { where, card, status, gaps, link } = row;
  const opened = useId();
  const what = typeof row.what === "string" ? row.what : figureText(row.what);
  const name =
    "fork" in where ? where.fork : "text" in where ? where.text : figureText(where.figure);
  const held = row.members?.flatMap((id) => members.get(id) ?? []) ?? [];
  const fresh = held.some(({ since }) => isNew(since, newFrom));
  const line = (
    <Row
      data={{ "data-upstream-row": row.id, "data-open": expanded ? "" : undefined }}
      icon={row.icon}
      mark={row.icon === "alert" && gaps?.length ? <Gaps gaps={gaps} /> : undefined}
      tone={row.tone}
      fresh={fresh && <NewDot words={`New since ${clockTime(newFrom ?? "", { hint: false })}`} />}
      strong={"fork" in where}
      where={
        card ? (
          <ForksCard card={card} count={name} name={`${name}, ${what}`} services={services} />
        ) : "fork" in where ? (
          <ForkName fork={where.fork} services={services} />
        ) : (
          name
        )
      }
      what={
        opens(row) ? (
          <button
            type="button"
            className="yours-head-button"
            aria-expanded={expanded}
            aria-controls={expanded ? opened : undefined}
            aria-label={`${name}, ${what}`}
            title={row.split}
            onClick={onToggle}
          >
            <span className="yours-chevron">
              <Icon name="chevR" size={13} stroke={2.25} />
            </span>
            {what}
          </button>
        ) : (
          <span title={row.split}>{what}</span>
        )
      }
      detail={row.detail ?? (row.names && <Names names={row.names} />)}
      status={<RowStatus status={status} gaps={gaps} />}
      open={link && <LinkPill link={link} title={`${linkPillText(link)}\n${link.url}`} />}
      when={<When row={row} />}
    />
  );
  return expanded && opens(row) ? (
    <>
      {line}
      <Opened id={opened} row={row} what={what} snapshot={snapshot} />
    </>
  ) : (
    line
  );
}

/** One lens of a stage: its calm line and notes, then its sections. */
export function Lens({
  lens,
  notes,
  snapshot,
  reading,
  open,
  onToggle,
}: {
  lens: UpstreamLens;
  notes?: readonly string[] | undefined;
  snapshot: ViewSnapshot;
  reading: boolean;
  /** The open row's id. */
  open: string | undefined;
  /** `member` is the Today member the row is, for Evidence. */
  onToggle(selection: OpenSelection | null, member?: string): void;
}) {
  const table = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    table.current?.querySelector("[data-open]")?.scrollIntoView?.({ block: "nearest" });
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.key !== "Escape") return;
      event.preventDefault();
      onToggle(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onToggle]);
  const services = new Set(treeServices(snapshot.tree));
  const members = new Map(
    snapshot.briefing.lines?.flatMap((line) => line.members.map((member) => [member.id, member])),
  );
  return (
    <div
      className="today-table"
      data-chips={
        lens.sections.some(({ rows }) => rows.some(({ status }) => status[0]?.chip)) || undefined
      }
      ref={table}
    >
      {lens.calm === "partial" && (
        <Calm line={{ text: CALM_PARTIAL, aside: "partial read", mark: "alert" }} />
      )}
      {lens.calm === "clear" && (
        <Calm
          line={{
            text: CALM,
            mark: "tick",
            ...(reading ? { aside: `as of ${clockTime(snapshot.sweptAt, { hint: false })}` } : {}),
          }}
        />
      )}
      {notes?.map((note) => (
        <p key={note} className="today-filter-note">
          {note}
        </p>
      ))}
      {lens.sections.map(({ id, label, window, at: due, rows }, at) => (
        <Section
          key={id}
          id={id}
          label={label}
          head={at === 0}
          live={rows.some(({ tone }) => tone === "work")}
          aside={window && <Window length={window} words={WINDOWS[window]} />}
          end={due && <NextSync at={due} />}
        >
          {rows.map((row) => (
            <StageRow
              key={row.id}
              row={row}
              snapshot={snapshot}
              members={members}
              services={services}
              newFrom={snapshot.briefing.today?.newFrom}
              expanded={row.id === open}
              onToggle={() =>
                onToggle(
                  row.id === open ? null : { kind: "item", id: row.id },
                  members.has(row.id) ? row.id : undefined,
                )
              }
            />
          ))}
        </Section>
      ))}
    </div>
  );
}
