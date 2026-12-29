// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Link, ServiceRow, ViewSnapshot } from "@spi-code/contracts";
import { Fragment, useEffect, useId, useRef, useState } from "react";
import { navigate, type ServiceRoute } from "../../app/navigation.js";
import { Icon } from "../../components/icons/Icon.js";
import { LinkPill, linkPillText } from "../../components/kit/LinkPill.js";
import { type OpenedContent, restatesHeadline } from "../../components/opened-body/content.js";
import { askTarget, OpenedBody } from "../../components/opened-body/OpenedBody.js";
import { plainTitle } from "../../text.js";
import { useAskAbout } from "../../threads/AskAboutThis.js";
import { RequestOwner } from "../../threads/RequestOwner.js";
import { clockTime, timedText } from "../../time.js";
import { RowCard } from "../today/Card.js";
import { countText } from "../today/counts.js";
import {
  Ago,
  ageInOneUnit,
  Due,
  PlaceLink,
  Relative,
  Row,
  relative,
  Status,
} from "../today/parts.js";
import { Group, ItemLink } from "../upstream/Rows.js";
import "../upstream/upstream.css";
import { gapSelection, gapText } from "../upstream/words.js";
import { LastRun, OverviewStatus } from "./overview/OverviewStatus.js";
import { PullBody } from "./PullBody.js";
import { Parts } from "./parts.js";
import { Bars, Result } from "./Strip.js";
import { serviceWorkOf } from "./work.logic.js";

const TAB_LABELS = {
  overview: "Overview",
  upstream: "Upstream",
  pulls: "PRs and issues",
  runs: "Runs",
  security: "Security",
} as const;

const runLabel = (label: string) => (/^Attempt \d+$/.test(label) ? label : "Run");

/** What a row is drawn with, whichever section holds it. */
export type RowContext = {
  id: string;
  snapshot: ViewSnapshot;
  tab: "overview" | "upstream" | "pulls" | "runs" | "security";
  /** The id, or another id, of the row the route opens. */
  open: string | undefined;
  focus: number | undefined;
};

/** The severities whose name is in weight. */
const HEAVY: ReadonlySet<string> = new Set(["Critical", "High"]);

type FoldGroup = NonNullable<ServiceRow["fold"]>[number];
type ChildRow = FoldGroup["rows"][number];

/** Where a row is addressed: a request by its kind and number on PRs and issues, any other row by its id. */
function routeOf(row: ChildRow, { id, tab }: RowContext): ServiceRoute {
  if (tab !== "pulls") return { kind: "service", id, tab, row: row.id };
  for (const own of [row.id, ...(row.ids ?? [])]) {
    const [, kind, number] = /^(pulls|issues):(\d+)$/.exec(own) ?? [];
    if (kind && number) return { kind: "service", id, tab: kind, row: number };
  }
  return { kind: "service", id, tab };
}

const opensAt = ({ id, ids }: ChildRow, { open }: RowContext) =>
  open !== undefined && (id === open || !!ids?.includes(open));

const toggle = (row: ChildRow, context: RowContext, open: boolean) =>
  navigate(open ? routeOf(row, context) : { kind: "service", id: context.id, tab: context.tab });

function When({ row }: { row: ChildRow }) {
  if (row.deadline)
    return (
      <Due
        at={row.deadline.at}
        reason={printed(row.deadline.reason)}
        tone={row.tone === "bad" ? "bad" : "warn"}
        age={row.age}
        since={row.at}
      />
    );
  if (row.due) return <Relative at={row.due} />;
  if (row.at) return <Ago age={row.age ?? "0m"} since={row.at} />;
  return <Ago age={row.age} />;
}

/** What a row says; one due daily says at which clock time here. */
function whatOf({ what, due, daily }: ChildRow) {
  if (!due || !daily) return plainTitle(what);
  const clock = clockTime(due, { now: Date.parse(due) });
  const hour = Number(clock.slice(0, 2));
  return `${hour >= 18 || hour < 6 ? "nightly" : "daily"} at ${clock}`;
}

/** The place or tab Open leads to when the row has no link out. */
function Leads({ row, id }: { row: ChildRow; id: string }) {
  if (row.opens)
    return (
      <PlaceLink
        label={TAB_LABELS[row.opens]}
        onOpen={() => navigate({ kind: "service", id, ...(row.opens ? { tab: row.opens } : {}) })}
      />
    );
  if (row.place === "environment")
    return <PlaceLink label="Environment" onOpen={() => navigate({ kind: "environment" })} />;
  return row.place ? (
    <PlaceLink label="Template" onOpen={() => navigate({ kind: "engineering-system" })} />
  ) : null;
}

const printed = (text: string) => plainTitle(timedText(text, { hint: false }));

const finished = ({ status }: ChildRow) =>
  status.some(({ word }) => word === "merged" || word === "closed");

function pullOf(row: ChildRow, { id, snapshot }: RowContext) {
  if (finished(row)) return undefined;
  return serviceWorkOf(snapshot, id)?.pulls.rows.find(
    (pr) => pr.state === "open" && pr.url === row.link?.url,
  );
}

const opens = (row: ChildRow, context: RowContext) =>
  context.tab !== "overview" &&
  (!!(row.groups ?? row.rest ?? row.also ?? row.tabs ?? row.item) || !!pullOf(row, context));

/** A row opened in place: its own groups, its pull request, then what it links to. */
function Opened({
  row,
  context,
  onClose,
}: {
  row: ChildRow;
  context: RowContext;
  onClose(): void;
}) {
  const { id } = context;
  const pull = pullOf(row, context);
  const groups = row.groups ?? [];
  const links: Link[] = [
    ...(row.also ?? []),
    ...(row.link?.kind === "pr"
      ? (["Checks", "Files"] as const).map((label) => ({
          kind: "other" as const,
          label,
          url: `${row.link?.url}/${label.toLowerCase()}`,
        }))
      : []),
  ];
  const content: OpenedContent = {
    title: row.what,
    place: { label: id, destination: routeOf(row, context) },
    subject: row.item ? { kind: "item", id: row.item } : null,
    ...(row.item ? { scope: id } : {}),
    ...(row.link ? { primary: row.link } : {}),
    links,
    shown: groups.flatMap(({ items }) => items.flatMap(({ link }) => link ?? [])),
  };
  return (
    <div className="upstream-opened">
      {groups.map((group) => (
        <Group
          key={group.id}
          what={row.what}
          group={{
            ...group,
            items: group.items.map((item) => ({ ...item, title: printed(item.title) })),
          }}
        />
      ))}
      {row.rest && !restatesHeadline(row.rest, row.what) && (
        <div className="upstream-item upstream-item--rest">
          <span>Cause</span>
          <span>{printed(row.rest)}</span>
        </div>
      )}
      {pull?.state === "open" && <PullBody pr={pull} under={groups.length > 0} />}
      <OpenedBody
        content={content}
        selection={{ kind: "row", id: row.id }}
        origin="today"
        {...(row.link ? { rowUrl: row.link.url } : {})}
        actions={row.tabs?.map((tab) => (
          <PlaceLink
            key={tab}
            label={TAB_LABELS[tab]}
            onOpen={() =>
              navigate({ kind: "service", id, tab, ...(tab === "overview" ? { row: row.id } : {}) })
            }
          />
        ))}
        onClose={onClose}
      />
    </div>
  );
}

/** Moves focus to a row's control each time the route asks for it. */
function useFocus(focused: boolean, focus: number | undefined) {
  const control = useRef<HTMLButtonElement & HTMLSpanElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new focus request moves focus to the same open row
  useEffect(() => {
    if (!focused) return;
    const line = control.current?.closest("[data-row]");
    const at = line?.querySelector("button") ?? line?.querySelector<HTMLElement>("a[href]");
    at?.focus({ preventScroll: true });
    line?.scrollIntoView?.({ block: "nearest" });
  }, [focused, focus]);
  return control;
}

/** A folded request's Status in words and its grey line; a saved sweep's says no more than that it fails. */
const saidIn = ({ states, status, notes = [] }: ChildRow) => [
  ...(states ?? []).map(({ text }) => ({ text })),
  ...notes,
  ...(states
    ? []
    : status.filter(({ word }) => word === "failing").map(({ word }) => ({ text: word }))),
];

/** One request a fold holds, opened in place. */
function FoldItem({ row, context }: { row: ChildRow; context: RowContext }) {
  const opened = opensAt(row, context);
  const head = useFocus(opened, context.focus);
  const notes = saidIn(row);
  return (
    <>
      <div
        className="upstream-item"
        data-row={row.id}
        data-open={opened ? "" : undefined}
        data-held={row.held ? "" : undefined}
      >
        <span>{row.link && <ItemLink link={row.link} />}</span>
        <span className="upstream-item-title">
          <button
            ref={head}
            type="button"
            className="yours-head-button"
            aria-expanded={opened}
            onClick={() => toggle(row, context, !opened)}
          >
            {whatOf(row)}
          </button>
          {notes.length > 0 && (
            <small>
              <Parts parts={notes} />
            </small>
          )}
          {row.link && <RequestOwner url={row.link.url} compact />}
        </span>
        <span className="yours-when">
          <When row={row} />
        </span>
      </div>
      {opened && (
        <Opened
          row={row}
          context={context}
          onClose={() => {
            toggle(row, context, false);
            head.current?.focus();
          }}
        />
      )}
    </>
  );
}

function FoldBody({
  id,
  groups,
  context,
}: {
  id: string;
  groups: readonly FoldGroup[];
  context: RowContext;
}) {
  return (
    <div className="upstream-opened" id={id}>
      {groups.map(({ id, label, count, rows }) => [
        label && (
          <h3 key={`${id}:head`}>
            <i aria-hidden="true" />
            {label} {count && <b>{countText(count)}</b>}
          </h3>
        ),
        ...rows.map((row) => <FoldItem key={row.id} row={row} context={context} />),
      ])}
    </div>
  );
}

/** A Backlog fold's PRs, in a card on its "n PRs" pill: each PR, what it is, its gate and age. */
function FoldCard({
  row,
  fold,
  context,
}: {
  row: ServiceRow;
  fold: readonly FoldGroup[];
  context: RowContext;
}) {
  const rows = fold.flatMap(({ rows }) => rows);
  return (
    <RowCard
      pill
      trigger={`${rows.length} PRs`}
      name={`${plainTitle(row.what)}: ${rows.length} PRs`}
      groups={fold.map(({ label, rows }) => ({
        label,
        lines: rows.map((child) => {
          const notes = saidIn(child);
          return {
            key: child.id,
            name: child.link && <LinkPill link={child.link} />,
            links: [],
            what: (
              <>
                {whatOf(child)}
                {notes.length > 0 && (
                  <>
                    {" · "}
                    <Parts parts={notes} />
                  </>
                )}
              </>
            ),
            note:
              ageInOneUnit(child.age) ??
              (child.at ? relative(child.at, Date.now()).replace(/ ago$/, "") : undefined),
          };
        }),
      }))}
      services={new Set([context.id])}
      above
      end
    />
  );
}

/** An Overview row's What, with its next move, its cause or what it holds on hover. */
function Hovered({
  row,
  hover,
  context,
}: {
  row: ServiceRow;
  hover: NonNullable<ServiceRow["hover"]>;
  context: RowContext;
}) {
  const { id } = context;
  const ask = useAskAbout(
    askTarget({
      title: row.what,
      place: { label: id, destination: routeOf(row, context) },
      subject: row.item ? { kind: "item", id: row.item } : null,
      ...(row.item ? { scope: id } : {}),
      ...(row.link ? { primary: row.link } : {}),
      links: row.also ?? [],
      shown: (row.groups ?? []).flatMap(({ items }) => items.flatMap(({ link }) => link ?? [])),
    }),
  );
  return (
    <RowCard
      trigger={whatOf(row)}
      name={`${row.part}: ${whatOf(row)}`}
      lead={
        (hover.lead || hover.note) && (
          <>
            {hover.lead && printed(hover.lead)}
            {hover.note && <small>{printed(hover.note)}</small>}
          </>
        )
      }
      groups={(hover.groups ?? []).map(({ label, lines }) => ({
        label,
        lines: lines.map(({ text, note }, at) => ({
          key: `${at}:${text}`,
          links: [],
          what: printed(text),
          note,
        })),
      }))}
      ask={ask}
      services={new Set([id])}
      above="room"
    />
  );
}

/** The card of a Blocked or To do row a sweep saved before core gave rows one: its next move and its groups. */
function savedHover({ item, next, groups = [] }: ServiceRow): ServiceRow["hover"] {
  if (!next && !(item && groups.length)) return undefined;
  return {
    ...(next ? { lead: next } : {}),
    groups: groups.map(({ label, items }) => ({
      ...(label ? { label } : {}),
      lines: items.map(({ lead, title, detail }) => ({
        text: [lead, title].filter(Boolean).join(" · "),
        ...(detail ? { note: detail } : {}),
      })),
    })),
  };
}

/** One row under Today's columns, with the part of the fork it is about in place of its name. */
export function ServiceRowView({ row, context }: { row: ServiceRow; context: RowContext }) {
  const { link, notes, closed = [], last, states } = row;
  const hover = context.tab === "overview" ? (row.hover ?? savedHover(row)) : undefined;
  const next = hover ? undefined : row.next;
  const carded = !!row.fold && row.id.startsWith("backlog:");
  const fold = carded ? undefined : row.fold;
  const body = useId();
  const child = row.fold?.flatMap(({ rows }) => rows).find((own) => opensAt(own, context));
  const focused = opensAt(row, context);
  const routed = !!child || (!!fold && focused);
  const [unfolded, setUnfolded] = useState(routed);
  useEffect(() => {
    if (routed) setUnfolded(true);
  }, [routed]);
  const opening = !!fold || opens(row, context);
  const opened = fold ? unfolded || routed : focused && opening;
  const head = useFocus(focused || (carded && !!child), context.focus);
  const press = () => {
    if (!fold) return toggle(row, context, !opened);
    if (routed) toggle(child ?? row, context, false);
    setUnfolded(!opened);
  };
  return (
    <>
      <Row
        data={{
          "data-row": row.id,
          "data-open":
            opened || ((carded || context.tab === "overview") && (focused || !!child))
              ? ""
              : undefined,
          "data-held": row.held ? "" : undefined,
        }}
        icon={row.icon}
        tone={row.held ? undefined : row.tone}
        strong={context.tab !== "security" || HEAVY.has(row.part)}
        where={row.part}
        what={
          row.bars ? (
            <Bars name={row.part} bars={row.bars} />
          ) : opening ? (
            <button
              ref={head}
              type="button"
              className="yours-head-button"
              aria-expanded={opened}
              {...(fold && opened ? { "aria-controls": body } : {})}
              onClick={press}
            >
              <span className="yours-chevron">
                <Icon name="chevR" size={13} stroke={2.25} />
              </span>
              {whatOf(row)}
            </button>
          ) : (
            <span ref={head}>
              {hover ? <Hovered row={row} hover={hover} context={context} /> : whatOf(row)}
            </span>
          )
        }
        detail={
          (notes || next || last || closed.length > 0) && (
            <>
              {notes && <Parts parts={notes} />}
              {last && (
                <>
                  {notes && " · "}
                  <LastRun last={last} />
                </>
              )}
              {closed.map((pull, at) => (
                <Fragment key={pull.url}>
                  {(notes || at > 0) && " · "}
                  <span className="service-closed">
                    <ItemLink link={pull} text={`${pull.label} ↗`} />
                  </span>
                </Fragment>
              ))}
              {next && (
                <span className="service-next">
                  <span aria-hidden="true">→</span> {printed(next)}
                </span>
              )}
            </>
          )
        }
        status={
          states ? (
            <OverviewStatus states={states} gaps={row.gaps} />
          ) : (
            <>
              <Status
                pairs={row.status.map(({ count, word, tone }, at) => ({
                  n: count.atLeast && count.n === 0 ? "?" : countText(count),
                  word,
                  tone:
                    at > 0 && word === "running" && row.retry && !row.held && !count.atLeast
                      ? ("work" as const)
                      : tone,
                }))}
                {...(!row.bars && row.gaps?.length
                  ? { gap: gapText(row.gaps), selection: gapSelection(row.gaps) }
                  : {})}
              />
              {row.bars && <Result row={row} />}
            </>
          )
        }
        open={
          carded && row.fold ? (
            <FoldCard row={row} fold={row.fold} context={context} />
          ) : link || row.live ? (
            <>
              {link && (
                <LinkPill
                  link={link}
                  title={`${linkPillText(link)}\n${link.url}`}
                  {...(link.kind === "run" ? { label: runLabel(link.label) } : {})}
                />
              )}
              {row.retry && <LinkPill link={row.retry} label={row.retry.label} />}
              {row.live && <LinkPill link={row.live} label={row.live.label} />}
              {link && <RequestOwner url={link.url} compact />}
            </>
          ) : (
            <Leads row={row} id={context.id} />
          )
        }
        when={<When row={row} />}
      />
      {fold && opened && <FoldBody id={body} groups={fold} context={context} />}
      {!fold && opened && (
        <Opened
          row={row}
          context={context}
          onClose={() => {
            toggle(row, context, false);
            head.current?.focus();
          }}
        />
      )}
    </>
  );
}
