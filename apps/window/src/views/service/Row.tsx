// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Link, ServiceRow, ViewSnapshot } from "@spi-code/contracts";
import { useEffect, useRef } from "react";
import { navigate } from "../../app/navigation.js";
import { Icon } from "../../components/icons/Icon.js";
import { LinkPill, linkPillText } from "../../components/kit/LinkPill.js";
import { type OpenedContent, restatesHeadline } from "../../components/opened-body/content.js";
import { OpenedBody } from "../../components/opened-body/OpenedBody.js";
import { plainTitle } from "../../text.js";
import { RequestOwner } from "../../threads/RequestOwner.js";
import { clockTime, timedText } from "../../time.js";
import { countText } from "../today/counts.js";
import { Ago, Due, PlaceLink, Relative, Row, Status } from "../today/parts.js";
import { Group } from "../upstream/Rows.js";
import "../upstream/upstream.css";
import { gapSelection, gapText } from "../upstream/words.js";
import { PullBody } from "./PullBody.js";
import { Parts } from "./parts.js";
import { Bars, Result } from "./Strip.js";
import { serviceWorkOf } from "./work-list.js";

const TAB_LABELS = {
  overview: "Overview",
  upstream: "Upstream",
  pulls: "Pull requests",
  runs: "Runs",
} as const;

const runLabel = (label: string) => (/^Attempt \d+$/.test(label) ? label : "Run");

/** What a row is drawn with, whichever section holds it. */
export type RowContext = {
  id: string;
  snapshot: ViewSnapshot;
  tab: "overview" | "runs";
  open: string | undefined;
  focus: number | undefined;
  toggle(row: string | undefined): void;
};

function When({ row }: { row: ServiceRow }) {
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
function whatOf({ what, due, daily }: ServiceRow) {
  if (!due || !daily) return plainTitle(what);
  const clock = clockTime(due, { now: Date.parse(due) });
  const hour = Number(clock.slice(0, 2));
  return `${hour >= 18 || hour < 6 ? "nightly" : "daily"} at ${clock}`;
}

/** The place or tab Open leads to when the row has no link out. */
function Leads({ row, id }: { row: ServiceRow; id: string }) {
  if (row.opens)
    return (
      <PlaceLink
        label={TAB_LABELS[row.opens]}
        onOpen={() => navigate({ kind: "service", id, tab: row.opens ?? "upstream" })}
      />
    );
  if (row.place === "environment")
    return <PlaceLink label="Environment" onOpen={() => navigate({ kind: "environment" })} />;
  return row.place ? (
    <PlaceLink label="Template" onOpen={() => navigate({ kind: "engineering-system" })} />
  ) : null;
}

const printed = (text: string) => plainTitle(timedText(text, { hint: false }));

function pullOf(row: ServiceRow, { id, snapshot }: RowContext) {
  return serviceWorkOf(snapshot, id)?.pulls.rows.find(
    (pr) => pr.state === "open" && pr.url === row.link?.url,
  );
}

const opens = (row: ServiceRow, context: RowContext) =>
  !!(row.groups ?? row.rest ?? row.also ?? row.tabs ?? row.item) || !!pullOf(row, context);

/** A row opened in place: its own groups, its pull request, then what it links to. */
function Opened({
  row,
  context,
  onClose,
}: {
  row: ServiceRow;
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
    place: { label: id, destination: { kind: "service", id, tab: context.tab, row: row.id } },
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

/** One row under Today's columns, with the part of the fork it is about in place of its name. */
export function ServiceRowView({ row, context }: { row: ServiceRow; context: RowContext }) {
  const { open, focus, toggle } = context;
  const opening = opens(row, context);
  const focused = row.id === open;
  const opened = focused && opening;
  const head = useRef<HTMLButtonElement & HTMLSpanElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new focus request moves focus to the same open row
  useEffect(() => {
    if (!focused) return;
    const line = head.current?.closest("[data-row]");
    line?.querySelector("button")?.focus({ preventScroll: true });
    line?.scrollIntoView?.({ block: "nearest" });
  }, [focused, focus]);
  const { link, notes, next } = row;
  return (
    <>
      <Row
        data={{
          "data-row": row.id,
          "data-open": opened ? "" : undefined,
          "data-held": row.held ? "" : undefined,
        }}
        icon={row.icon}
        tone={row.tone}
        strong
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
              onClick={() => toggle(opened ? undefined : row.id)}
            >
              <span className="yours-chevron">
                <Icon name="chevR" size={13} stroke={2.25} />
              </span>
              {whatOf(row)}
            </button>
          ) : (
            <span ref={head}>{whatOf(row)}</span>
          )
        }
        detail={
          (notes || next) && (
            <>
              {notes && <Parts parts={notes} />}
              {next && (
                <span className="service-next">
                  <span aria-hidden="true">→</span> {printed(next)}
                </span>
              )}
            </>
          )
        }
        status={
          <>
            <Status
              pairs={row.status.map(({ count, word, tone }) => ({
                n: count.atLeast && count.n === 0 ? "?" : countText(count),
                word,
                tone,
              }))}
              {...(!row.bars && row.gaps?.length
                ? { gap: gapText(row.gaps), selection: gapSelection(row.gaps) }
                : {})}
            />
            {row.bars && <Result row={row} />}
          </>
        }
        open={
          link ? (
            <>
              <LinkPill
                link={link}
                title={`${linkPillText(link)}\n${link.url}`}
                {...(link.kind === "run" ? { label: runLabel(link.label) } : {})}
              />
              {row.retry && <LinkPill link={row.retry} label={row.retry.label} />}
              <RequestOwner url={link.url} compact />
            </>
          ) : (
            <Leads row={row} id={context.id} />
          )
        }
        when={<When row={row} />}
      />
      {opened && (
        <Opened
          row={row}
          context={context}
          onClose={() => {
            toggle(undefined);
            head.current?.focus();
          }}
        />
      )}
    </>
  );
}
