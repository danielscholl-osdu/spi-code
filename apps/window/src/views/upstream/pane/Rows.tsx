// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { TodayMember, UpstreamLens, UpstreamRow, ViewSnapshot } from "@spi-code/contracts";
import { treeServices } from "../../../app/queue.js";
import { Icon } from "../../../components/icons/Icon.js";
import { LinkPill, linkPillText } from "../../../components/kit/LinkPill.js";
import { clockTime } from "../../../time.js";
import { CALM, CALM_PARTIAL, Calm } from "../../today/calm.js";
import { Ago, Due, ForkName, Names, Relative, Row, Section, Status } from "../../today/parts.js";
import { isNew } from "../../today/Table.js";
import { figureText, gapText, shown } from "./words.js";

type TodayHistory = NonNullable<ViewSnapshot["briefing"]["today"]>["history"] | undefined;

const WINDOWS = { "24h": "The last 24 hours", "14d": "The last 14 days" } as const;

function Window({ length }: { length: keyof typeof WINDOWS }) {
  return (
    <span
      className="yours-window today-tipped"
      role="note"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the window's words show on focus as on hover
      tabIndex={0}
      aria-label={`${length}. ${WINDOWS[length]}`}
      data-tip={WINDOWS[length]}
    >
      <Icon name="clock" size={13} />
      {length}
    </span>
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

function StageRow({
  row,
  members,
  services,
  history,
}: {
  row: UpstreamRow;
  members: ReadonlyMap<string, TodayMember>;
  services: ReadonlySet<string>;
  history: TodayHistory;
}) {
  const { where, what, status, gaps, link } = row;
  const held = status.flatMap(({ member }) => members.get(member ?? "") ?? []);
  const since =
    history && isNew(held, history) && `New since ${clockTime(history.from, { hint: false })}`;
  return (
    <Row
      data={{ "data-upstream-row": row.id }}
      icon={row.icon}
      tone={row.tone}
      fresh={since && <span className="yours-new" role="img" aria-label={since} title={since} />}
      strong={"fork" in where}
      where={
        "fork" in where ? (
          <ForkName fork={where.fork} services={services} />
        ) : "figure" in where ? (
          figureText(where.figure)
        ) : (
          where.text
        )
      }
      what={<span title={row.split}>{typeof what === "string" ? what : figureText(what)}</span>}
      detail={row.detail ?? (row.names && <Names names={row.names} />)}
      status={
        <Status
          pairs={status.map(({ count, word, tone, title }) => ({
            n: shown(count),
            word,
            tone,
            title,
          }))}
          gap={gaps?.length ? gapText(gaps) : undefined}
        />
      }
      open={link && <LinkPill link={link} title={`${linkPillText(link)}\n${link.url}`} />}
      when={<When row={row} />}
    />
  );
}

/** One lens of a stage: its calm line and notes, then its sections. */
export function Lens({
  lens,
  notes,
  snapshot,
  reading,
}: {
  lens: UpstreamLens;
  notes?: readonly string[] | undefined;
  snapshot: ViewSnapshot;
  reading: boolean;
}) {
  const services = new Set(treeServices(snapshot.tree));
  const members = new Map(
    snapshot.briefing.lines?.flatMap((line) => line.members.map((member) => [member.id, member])),
  );
  return (
    <div className="today-table">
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
      {lens.sections.map(({ id, label, window, rows }, at) => (
        <Section
          key={id}
          id={id}
          label={label}
          head={at === 0}
          live={rows.some(({ tone }) => tone === "work")}
          aside={window && <Window length={window} />}
        >
          {rows.map((row) => (
            <StageRow
              key={row.id}
              row={row}
              members={members}
              services={services}
              history={snapshot.briefing.today?.history}
            />
          ))}
        </Section>
      ))}
    </div>
  );
}
