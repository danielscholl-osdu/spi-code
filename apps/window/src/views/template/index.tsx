// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Reading, RepoEntry, RepoLine, ViewSnapshot } from "@spi-code/contracts";
import { useEffect, useRef } from "react";
import { useStore } from "zustand";
import {
  navigate,
  type OpenSelection,
  replaceRoute,
  sameRoute,
  setOpenSelection,
} from "../../app/navigation.js";
import { type QueueEntry, treeServices } from "../../app/queue.js";
import { SectionEvidence } from "../../components/evidence/SectionEvidence.js";
import { itemContent, usePlaceOpening } from "../../components/place/opening.js";
import { Place } from "../../components/place/Place.js";
import { isReadFigure, RepositoryFacts } from "../../components/place/RepositoryFacts.js";
import { Popover } from "../../components/popover/Popover.js";
import { RepositoryMenu } from "../../components/repository/RepositoryMenu.js";
import { watchStore } from "../../store/watch.js";
import { plainTitle } from "../../text.js";
import { TimedText } from "../../time.js";
import { focusForkPull } from "../today/Forks.js";
import { homeLines } from "../today/Table.js";
import { OwnWork } from "./Own.js";
import { QueueRow } from "./QueueRow.js";
import { Rollout, rolloutLadder } from "./Rollout.js";
import { heldOwnPulls, rlineTarget, TEMPLATE_REPOSITORY } from "./rline.js";
import "./template.css";
import { ScopeThreads } from "../../threads/ScopeThreads.js";

const ROLLOUT = "rollout";
const NO_READING: Reading = { anchor: { kind: "engineering" }, content: null };

function templateParts({ briefing }: ViewSnapshot) {
  const fact = briefing.repositories.template;
  const queue: QueueEntry[] = [
    ...briefing.focus.map((item, index) => ({ item, pointer: `/briefing/focus/${index}` })),
    ...briefing.rest.map((item, index) => ({ item, pointer: `/briefing/rest/${index}` })),
  ];
  const repoIndex = briefing.repositories.rows.findIndex(
    ({ name }) => name === TEMPLATE_REPOSITORY,
  );
  const repository = briefing.repositories.rows[repoIndex];
  return {
    fact: fact && { fact, pointer: "/briefing/repositories/template" },
    rollout: queue.find(({ item }) => item.id === ROLLOUT),
    repository: repository && {
      entry: repository,
      index: repoIndex,
      pointer: `/briefing/repositories/rows/${repoIndex}`,
    },
  };
}

type LineRow = { key: string; line: RepoLine };

function repositorySections(entry: RepoEntry, pointer: string) {
  return entry.sections.flatMap((section, sectionIndex) =>
    section.lines.length > 0
      ? [
          {
            section,
            lines: section.lines.map((line, index): LineRow => {
              const at = `${pointer}/sections/${sectionIndex}/lines/${index}`;
              return { key: line.id ?? at, line };
            }),
          },
        ]
      : [],
  );
}

function LineText({ line }: { line: RepoLine }) {
  return (
    <>
      <span className="template-line-tag">{line.tag}</span>
      <span>
        <span className="template-line-text">{plainTitle(line.text)}</span>
        <span className="template-line-sub">{plainTitle(line.sub)}</span>
      </span>
    </>
  );
}

const ENGINEERING = { kind: "engineering-system" } as const;

const OWN_PULLS = "On osdu-spi: ";

/** The reading's folded line without the osdu-spi pull requests a row on this tab already holds. */
export function foldedWithout(folded: string | null, held: ReadonlySet<string>): string | null {
  const at = folded?.lastIndexOf(OWN_PULLS) ?? -1;
  if (!folded || at < 0 || !held.size) return folded;
  const pulls = folded
    .slice(at + OWN_PULLS.length)
    .replace(/\.$/, "")
    .split(/; (?=PR #\d+ )/);
  const kept = pulls.filter((pull) => !held.has(/^PR #(\d+) /.exec(pull)?.[1] ?? ""));
  if (kept.length === pulls.length) return folded;
  const rest = kept.length ? `${OWN_PULLS}${kept.join("; ")}.` : "";
  return [folded.slice(0, at).trimEnd(), rest].filter(Boolean).join(" ") || null;
}

export default function Template({ store = watchStore }: { store?: typeof watchStore }) {
  const snapshot = useStore(store, (state) => state.snapshot?.body);
  const pane = useRef<HTMLDivElement>(null);
  const { marked, anchor, opener, openItem, close } = usePlaceOpening(pane, snapshot);
  const rline = marked?.kind === "rline" ? marked.id : undefined;
  const focusRow = useRef<OpenSelection | null>(null);
  const focusLine = useRef<string | null>(null);
  useEffect(() => {
    if (!snapshot || rline === undefined) return;
    const { route, open, line, pull, keep } = rlineTarget(rline, snapshot);
    if (open && pull) focusForkPull(open.id, pull);
    if (!sameRoute(route, ENGINEERING)) replaceRoute(route);
    else if (open) focusRow.current = open;
    else if (line) focusLine.current = line;
    if (!keep) setOpenSelection(open ?? null);
  }, [snapshot, rline]);
  useEffect(() => {
    const id = focusLine.current;
    if (id === null) return;
    const line = [
      ...(pane.current?.querySelectorAll<HTMLElement>(".template-details li[data-line]") ?? []),
    ].find(({ dataset }) => dataset.line === id);
    if (!line) return;
    focusLine.current = null;
    const details = line.closest("details");
    if (details && !details.open) details.open = true;
    line.focus({ preventScroll: true });
    line.scrollIntoView?.({ block: "nearest" });
  });
  useEffect(() => {
    const row = focusRow.current;
    if (row?.kind !== "item") return;
    const head = [
      ...(pane.current?.querySelectorAll<HTMLElement>(".template-own .yours-row[data-item-id]") ??
        []),
    ].find(({ dataset }) => dataset.itemId === row.id);
    const button = head?.querySelector<HTMLElement>(".yours-head-button");
    if (!button) return;
    focusRow.current = null;
    button.focus({ preventScroll: true });
    head?.scrollIntoView?.({ block: "nearest" });
  });
  const recorded =
    snapshot?.readings.find(({ anchor }) => anchor.kind === "engineering") ?? NO_READING;
  const reading =
    snapshot && recorded.content
      ? {
          ...recorded,
          content: {
            ...recorded.content,
            folded: foldedWithout(recorded.content.folded, heldOwnPulls(snapshot)),
          },
        }
      : recorded;
  const parts = snapshot && templateParts(snapshot);
  const sections =
    parts?.repository && repositorySections(parts.repository.entry, parts.repository.pointer);
  const ladder = snapshot && rolloutLadder(snapshot);
  const ownRow =
    marked?.kind === "item" &&
    homeLines(snapshot?.briefing.lines ?? [], "engineering").some(({ members }) =>
      members.some(({ id }) => id === marked.id),
    );
  const opened =
    snapshot &&
    marked?.kind === "item" &&
    !ownRow &&
    !(marked.id === ROLLOUT && ladder?.rungs.some(({ member }) => member)) &&
    itemContent(snapshot, marked.id, {
      label: "Template",
      destination: ENGINEERING,
      selection: marked,
    });
  const isOpen = (selection: OpenSelection) =>
    marked?.kind === selection.kind && marked.id === selection.id;
  const fact = parts?.fact;
  const fleetFacts =
    snapshot?.briefing.repositories.facts
      .map((fact, index) => ({ fact, pointer: `/briefing/repositories/facts/${index}` }))
      .filter(({ fact }) => isReadFigure(fact.figure)) ?? [];
  return (
    <div className="inbox template" data-view-pane="engineering-system" ref={pane}>
      <Place
        name="Template"
        actions={<RepositoryMenu name={TEMPLATE_REPOSITORY} repo={parts?.repository?.entry.repo} />}
        reading={reading}
        snapshot={snapshot}
        services={treeServices(snapshot?.tree)}
        onNavigate={navigate}
        onSelect={openItem}
        belowTiles={snapshot && ladder && <Rollout ladder={ladder} snapshot={snapshot} />}
      />
      {snapshot && <OwnWork snapshot={snapshot} />}
      {snapshot &&
        parts &&
        (fact || parts.rollout || parts.repository || fleetFacts.length > 0) && (
          <details className="template-details">
            <summary>Details</summary>
            <div className="template-details-body">
              {fleetFacts.length > 0 && (
                <section aria-label="Fleet repositories">
                  <h2>Fleet repositories</h2>
                  <p data-pointer="/briefing/repositories/headline">
                    {snapshot.briefing.repositories.headline}
                  </p>
                  <dl className="template-fleet-facts">
                    {fleetFacts.map(({ fact, pointer }) => (
                      <div key={fact.label} data-pointer={pointer} data-tone={fact.tone}>
                        <dt>{fact.label}</dt>
                        <dd>
                          <strong>{fact.figure}</strong>
                          <span>{fact.sub}</span>
                        </dd>
                      </div>
                    ))}
                  </dl>
                </section>
              )}
              {fact && (
                <div className="inbox-facts" data-part="fact">
                  <div
                    className="inbox-fact"
                    data-tone={fact.fact.tone}
                    data-pointer={fact.pointer}
                  >
                    <div className="inbox-fact-label">{fact.fact.label}</div>
                    <div className="inbox-fact-figure">{fact.fact.figure}</div>
                    <div className="inbox-fact-sub">{fact.fact.sub}</div>
                  </div>
                  <SectionEvidence evidence={snapshot} prefixes={[fact.pointer]} />
                </div>
              )}
              {parts.rollout && (
                <section className="inbox-section" aria-label="Rollout" data-part="rollout">
                  <div className="inbox-section-header">
                    <h2>Rollout</h2>
                    <SectionEvidence evidence={snapshot} prefixes={[parts.rollout.pointer]} />
                  </div>
                  <ul className="inbox-rows">
                    <QueueRow
                      entry={parts.rollout}
                      selected={isOpen({ kind: "item", id: parts.rollout.item.id })}
                      services={treeServices(snapshot.tree)}
                      onNavigate={navigate}
                      opens={opener({ kind: "item", id: parts.rollout.item.id })}
                    />
                  </ul>
                  {!!parts.rollout.item.more?.length && (
                    <dl className="template-detail" data-pointer={`${parts.rollout.pointer}/more`}>
                      {parts.rollout.item.more.map(({ label, text }) => (
                        <div key={label}>
                          <dt>{label}</dt>
                          <dd>
                            <TimedText text={text} hint={false} />
                          </dd>
                        </div>
                      ))}
                    </dl>
                  )}
                </section>
              )}
              {parts.repository && sections && (
                <section className="inbox-section" aria-label="Repository" data-part="repository">
                  <div className="inbox-section-header">
                    <h2>Repository</h2>
                    <span className="inbox-section-count">{parts.repository.entry.name}</span>
                    <SectionEvidence evidence={snapshot} prefixes={[parts.repository.pointer]} />
                  </div>
                  <RepositoryFacts
                    repository={parts.repository.entry}
                    pointer={parts.repository.pointer}
                  />
                  <button
                    type="button"
                    className="template-repo-lead"
                    data-pointer={parts.repository.pointer}
                    {...opener({ kind: "item", id: parts.repository.entry.id })}
                  >
                    <span className="template-repo-title" data-tone={parts.repository.entry.tone}>
                      {plainTitle(parts.repository.entry.title)}
                    </span>
                    <span className="template-line-sub">
                      {plainTitle(parts.repository.entry.sub)}
                    </span>
                  </button>
                  {sections.map(({ section, lines }) => (
                    <div
                      className="template-repo-section"
                      data-weight={section.weight}
                      key={section.title}
                    >
                      <h3>
                        {section.title}{" "}
                        <span className="inbox-section-count">
                          {section.count}
                          {section.rest}
                        </span>
                      </h3>
                      <ul className="template-lines">
                        {lines.map(({ key, line }) => (
                          <li
                            key={key}
                            data-tone={line.tone}
                            data-upstream={line.upstream || undefined}
                            data-line={line.id}
                            tabIndex={line.id ? -1 : undefined}
                          >
                            <LineText line={line} />
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                  {parts.repository.entry.note && (
                    <p className="template-note">{parts.repository.entry.note}</p>
                  )}
                </section>
              )}
            </div>
          </details>
        )}
      <ScopeThreads scope="template" />
      {opened && marked && anchor && (
        <Popover anchor={anchor} selection={marked} content={opened} onClose={close} />
      )}
    </div>
  );
}
