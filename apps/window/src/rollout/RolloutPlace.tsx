// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutPage } from "@spi-code/contracts";
import { useEffect, useState } from "react";
import { useStore } from "zustand";
import { isCovered } from "../app/covered.js";
import { navigate, routeHash } from "../app/navigation.js";
import { PaneTitle } from "../app/title-row.js";
import { Icon, type IconName } from "../components/icons/Icon.js";
import { watchStore } from "../store/watch.js";
import { ActArea, AutoSwitch } from "./ActArea.js";
import { actOf, sameServices } from "./act.js";
import { Bars, barId, Counts } from "./Bars.js";
import { Facts } from "./Facts.js";
import { Activity, TimeBar } from "./Times.js";
import "./rollout.css";

const HEADS: Record<RolloutPage["headline"]["icon"], IconName> = {
  reading: "loader",
  running: "loader",
  failed: "alert",
  warning: "alert",
  clock: "clock",
  approve: "fileCheck",
  merge: "merge",
  send: "arrowR",
  ready: "play",
  done: "tick",
};

const TEMPLATE = { kind: "today", tab: "template" } as const;

function Title({ page }: { page?: RolloutPage }) {
  return (
    <PaneTitle
      end={page?.sends ? <AutoSwitch auto={page.auto} target={page.target.sha} /> : undefined}
    >
      <a
        className="thread-crumb"
        href={routeHash(TEMPLATE)}
        onClick={(event) => {
          event.preventDefault();
          navigate(TEMPLATE);
        }}
      >
        Template
      </a>
      <span className="thread-crumb-slash" aria-hidden="true">
        /
      </span>
      <h1 data-place>{page ? `Rollout ${page.target.short}` : "Rollout"}</h1>
    </PaneTitle>
  );
}

function Rollout({ page }: { page: RolloutPage }) {
  /** What the person selected, which no read changes; null follows the headline. */
  const [picked, setPicked] = useState<string[] | null>(null);
  const { headline, bars, done, total } = page;
  const selected = picked ?? page.selected;
  const chosen = bars.filter(({ service }) => selected.includes(service));
  const opening = page.readAt === undefined;
  const pick = (services: string[]) =>
    setPicked(picked && sameServices(picked, services) ? null : services);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !isCovered()) setPicked(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div className="rollout-page">
      <Title page={page} />
      <section className="rp-card" aria-label="Rollout" data-tone={headline.tone}>
        <div className="rp-head">
          <div className="rp-lead">
            <span
              className="rp-tile"
              data-spin={HEADS[headline.icon] === "loader" ? "" : undefined}
              aria-hidden="true"
            >
              <Icon name={HEADS[headline.icon]} size={24} />
            </span>
            <div aria-live="polite">
              <h2>{headline.text}</h2>
              {!opening && (
                <p>
                  {done} of {total} done
                </p>
              )}
            </div>
          </div>
          <ActArea
            act={actOf(page, selected)}
            own={picked?.join() ?? ""}
            onLost={() => {
              const [first] = chosen.length ? chosen : bars;
              if (first) document.getElementById(barId(first.service))?.focus();
            }}
          />
        </div>
        <Bars bars={bars} selected={selected} opening={opening} onPick={pick} />
        <div className="rp-under">
          {!opening && <Counts bars={bars} selected={selected} onPick={pick} />}
          {!opening && <TimeBar time={page.time} />}
        </div>
        {!opening && <Facts bars={chosen} />}
      </section>
      {!opening && (
        <Activity
          activity={page.activity}
          only={chosen.length === 1 ? chosen[0]?.service : undefined}
        />
      )}
    </div>
  );
}

/** One template commit on its way to every fork that takes it: a bar each, and one place to act. */
export default function RolloutPlace() {
  const page = useStore(watchStore, (state) => state.snapshot?.body.rolloutPage);
  if (page) return <Rollout key={page.target.sha} page={page} />;
  return (
    <div className="rollout-page">
      <Title />
      <p className="rp-none">Rollout not read</p>
    </div>
  );
}
