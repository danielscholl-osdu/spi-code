// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceHomeRow } from "@spi-code/contracts";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { navigate } from "../../app/navigation.js";
import { useNow } from "../../components/evidence/useNow.js";
import { LinkPill, linkPillText } from "../../components/kit/LinkPill.js";
import type { OpenedContent } from "../../components/opened-body/content.js";
import { OpenedBody } from "../../components/opened-body/OpenedBody.js";
import { When, when } from "../../time.js";
import { ageInOneUnit } from "../today/parts.js";
import { Automation } from "./overview/Automation.js";
import { Blocked } from "./overview/Blocked.js";
import { OverviewCalm } from "./overview/OverviewCalm.js";
import { Todo } from "./overview/Todo.js";
import type { TabProps } from "./tabs.js";

const FOLDS = [
  { id: "shared", label: "Shared work", count: false },
  { id: "can-wait", label: "Can wait", count: true },
] as const;

function contentOf(row: ServiceHomeRow): OpenedContent {
  const [primary] = row.links;
  return {
    title: row.headline,
    place:
      row.section === "shared"
        ? { label: "Upstream", destination: { kind: "upstream" } }
        : { label: "Today", destination: { kind: "today" } },
    subject: null,
    cause: row.cause,
    ...(row.effect ? { effect: row.effect } : {}),
    steps: row.steps,
    ...(primary ? { primary } : {}),
    links: row.links,
  };
}

/** The fork's rows under Today's columns, then the folds its other tabs also hold. */
export function Overview(props: TabProps) {
  const { id, home, view, snapshot, row: open, focus } = props;
  const heads = useRef(new Map<string, HTMLButtonElement | null>());
  const toggle = (row: string | undefined) =>
    navigate({ kind: "service", id, tab: "overview", ...(row ? { row } : {}) });

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new focus request moves focus to the same open row
  useEffect(() => {
    const head = open ? heads.current.get(open) : undefined;
    head?.focus({ preventScroll: true });
    head?.closest("li")?.scrollIntoView?.({ block: "nearest" });
  }, [open, focus]);

  const item = (row: ServiceHomeRow) => {
    const opened = row.id === open;
    const [pill] = row.links;
    return (
      <li key={row.id} data-row={row.id} data-open={opened || undefined}>
        <div className="service-row">
          <span className="service-row-what">
            <button
              type="button"
              className="service-row-head"
              aria-expanded={opened}
              ref={(button) => {
                heads.current.set(row.id, button);
              }}
              onClick={() => toggle(opened ? undefined : row.id)}
            >
              {row.headline}
            </button>
            {row.section === "shared" && <span className="service-tag">Counted on Upstream</span>}
            {row.gate && <span className="service-row-gate">{row.gate}</span>}
          </span>
          <span className="service-row-open">{pill && <LinkPill link={pill} />}</span>
          <span className="service-row-age">
            {row.since && <Age since={row.since} age={row.age} />}
          </span>
        </div>
        {opened && (
          <div className="service-row-body">
            <OpenedBody
              content={contentOf(row)}
              selection={{ kind: "row", id: row.id }}
              origin="today"
              {...(pill ? { rowUrl: pill.url } : {})}
              onClose={() => {
                toggle(undefined);
                heads.current.get(row.id)?.focus();
              }}
            />
          </div>
        )}
      </li>
    );
  };
  const folds = FOLDS.map((fold) => ({
    ...fold,
    rows: home.overview.filter((row) => row.section === fold.id),
  })).filter(({ rows }) => rows.length > 0);
  const context = { id, snapshot, lines: snapshot.briefing.lines ?? [], open, focus, toggle };

  return (
    <div className="service-overview">
      {view ? (
        <div className="today-table">
          <OverviewCalm {...props} calm={view.overview.calm} />
          <Blocked view={view} context={context} />
          <Todo view={view} context={context} />
          <Automation view={view} context={context} />
        </div>
      ) : (
        <p className="service-quiet" data-quiet="unread">
          ⌀ This fork's rows were not read.
        </p>
      )}
      {folds.length > 0 && (
        <ul className="service-section-box service-folds">
          {folds.map((fold) => (
            <Fold
              key={fold.id}
              fold={fold}
              open={open}
              item={item}
              close={() => toggle(undefined)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

/** Shared work and Can wait as one line each that opens their rows. */
function Fold({
  fold,
  open,
  item,
  close,
}: {
  fold: { id: string; label: string; count: boolean; rows: ServiceHomeRow[] };
  open: string | undefined;
  item: (row: ServiceHomeRow) => ReactNode;
  close: () => void;
}) {
  const holds = fold.rows.some((row) => row.id === open);
  const [expanded, setExpanded] = useState(holds);
  const body = useId();
  useEffect(() => {
    if (holds) setExpanded(true);
  }, [holds]);
  const shown = expanded || holds;
  const names = fold.rows.map(({ links: [link], headline }) =>
    link ? linkPillText(link) : headline,
  );
  return (
    <li className="service-fold" data-section={fold.id}>
      <button
        type="button"
        className="service-fold-head"
        aria-expanded={shown}
        {...(shown ? { "aria-controls": body } : {})}
        onClick={() => {
          if (shown && holds) close();
          setExpanded(!shown);
        }}
      >
        <span className="service-fold-words">
          <b>
            {fold.label}
            {fold.count && ` ${fold.rows.length}`}
          </b>
          {" · "}
          {fold.id === "shared"
            ? `${fold.rows[0]?.headline} · Counted on Upstream`
            : names.join(" · ")}
        </span>
        <span className="service-fold-chevron" aria-hidden="true">
          ▸
        </span>
      </button>
      {shown && (
        <ul id={body} className="service-fold-rows">
          {fold.rows.map(item)}
        </ul>
      )}
    </li>
  );
}

/** The age Today shows for the same row, with its clock time on hover. */
function Age({ since, age }: { since: string; age: string | undefined }) {
  const now = useNow();
  if (!age) return <When at={since} />;
  return (
    <time dateTime={since} title={when(since, { now })}>
      {ageInOneUnit(age)}
    </time>
  );
}
