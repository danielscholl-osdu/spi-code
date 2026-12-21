// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Reading } from "@spi-code/contracts";
import { useEffect, useRef } from "react";
import { useStore } from "zustand";
import {
  navigate,
  type OpenSelection,
  openEvidence,
  replaceRoute,
  routeHash,
  sameRoute,
  setOpenSelection,
} from "../../app/navigation.js";
import { treeServices } from "../../app/queue.js";
import { itemContent, usePlaceOpening } from "../../components/place/opening.js";
import { Place } from "../../components/place/Place.js";
import { Popover } from "../../components/popover/Popover.js";
import { RepositoryMenu } from "../../components/repository/RepositoryMenu.js";
import { watchStore } from "../../store/watch.js";
import { useRollout } from "../../threads/rollout.js";
import { focusForkPull } from "../today/Forks.js";
import { homeLines } from "../today/Table.js";
import { NextMove } from "./NextMove.js";
import { OwnWork } from "./Own.js";
import { rolloutProjection } from "./projection.js";
import { rlineTarget, TEMPLATE_REPOSITORY } from "./rline.js";
import { RolloutState } from "./State.js";
import { Timeline } from "./Timeline.js";
import "./template.css";

const ROLLOUT = "rollout";
const NO_READING: Reading = { anchor: { kind: "engineering" }, content: null };
const ENGINEERING = { kind: "engineering-system" } as const;

export default function Template({ store = watchStore }: { store?: typeof watchStore }) {
  const snapshot = useStore(store, (state) => state.snapshot?.body);
  const pane = useRef<HTMLDivElement>(null);
  const { marked, anchor, openItem, close } = usePlaceOpening(pane, snapshot);
  const rline = marked?.kind === "rline" ? marked.id : undefined;
  const rung = marked?.kind === "rung";
  useEffect(() => {
    if (rung) setOpenSelection(null);
  }, [rung]);
  const focusRow = useRef<OpenSelection | null>(null);
  useEffect(() => {
    if (!snapshot || rline === undefined) return;
    const { route, open, pull, keep } = rlineTarget(rline, snapshot);
    if (open && pull) focusForkPull(open.id, pull);
    if (!sameRoute(route, ENGINEERING)) replaceRoute(route);
    else if (open) focusRow.current = open;
    if (!keep) setOpenSelection(open ?? null);
  }, [snapshot, rline]);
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
  const reading = recorded.content
    ? { ...recorded, content: { ...recorded.content, folded: null } }
    : recorded;
  const projection = snapshot && rolloutProjection(snapshot);
  const commit = useRollout(snapshot)?.rollout;
  const unsent = commit?.started === false && commit.rolledOut === false;
  const repository = snapshot?.briefing.repositories.rows.find(
    ({ name }) => name === TEMPLATE_REPOSITORY,
  );
  const ownRow =
    marked?.kind === "item" &&
    homeLines(snapshot?.briefing.lines ?? [], "engineering").some(({ members }) =>
      members.some(({ id }) => id === marked.id),
    );
  const opened =
    snapshot &&
    marked?.kind === "item" &&
    !ownRow &&
    marked.id !== ROLLOUT &&
    itemContent(snapshot, marked.id, {
      label: "Template",
      destination: ENGINEERING,
      selection: marked,
    });
  const head = projection?.head;
  const version = head?.label;
  const timeline = projection?.timeline;
  const todo = projection?.todo;
  return (
    <div className="inbox template" data-view-pane="engineering-system" ref={pane}>
      <Place
        name="Template"
        actions={
          <>
            <RepositoryMenu name={TEMPLATE_REPOSITORY} repo={repository?.repo}>
              {head && version && (
                <p className="template-menu-head">
                  {version} <code>{head.sha}</code>
                </p>
              )}
            </RepositoryMenu>
            {head && version && (
              <code className="template-version" title={head.sha}>
                {version}
              </code>
            )}
            {projection?.status && <RolloutState status={projection.status} unsent={unsent} />}
          </>
        }
        reading={reading}
        snapshot={snapshot}
        services={treeServices(snapshot?.tree)}
        onNavigate={navigate}
        onSelect={openItem}
        tiles={reading.content ? [] : undefined}
        groups={[]}
        readingLead={projection ? false : undefined}
        belowTiles={
          projection && (
            <div className="template-cards">
              {timeline ? (
                <Timeline timeline={timeline} />
              ) : (
                <p className="template-not-read">
                  Not read
                  <a
                    href={routeHash({ kind: "evidence" })}
                    onClick={(event) => {
                      event.preventDefault();
                      openEvidence({ kind: "item", id: "rollout" });
                    }}
                  >
                    Evidence ›
                  </a>
                </p>
              )}
              {snapshot && (
                <NextMove todo={todo} nextSync={projection.nextSync} snapshot={snapshot} />
              )}
            </div>
          )
        }
      />
      {snapshot && <OwnWork snapshot={snapshot} />}
      {opened && marked && anchor && (
        <Popover anchor={anchor} selection={marked} content={opened} onClose={close} />
      )}
    </div>
  );
}
