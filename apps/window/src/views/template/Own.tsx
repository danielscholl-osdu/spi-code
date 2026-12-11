// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { SecurityPane, TemplateRuns, ViewSnapshot } from "@spi-code/contracts";
import { navigate, setOpenSelection } from "../../app/navigation.js";
import { PlaceLink, Row, Status } from "../today/parts.js";
import { TodayTable } from "../today/Table.js";
import { TEMPLATE_REPOSITORY } from "./rline.js";

/** osdu-spi's runs not read whole say so in Backlog; the rest are in the repository menu's Actions. */
function RunsGap({ runs }: { runs: TemplateRuns | undefined }) {
  const state = runs?.state ?? "not-read";
  if (state !== "not-read" && state !== "partial") return null;
  return (
    <Row
      data={{ "data-own": "runs", "data-state": state }}
      icon="refresh"
      where=""
      what="Runs"
      detail={state === "partial" ? "Older runs not read" : "Not read"}
      status={
        <Status
          pairs={[{ n: "?", word: "runs" }]}
          gap={state === "partial" ? "older osdu-spi runs" : "osdu-spi's runs"}
        />
      }
    />
  );
}

/** osdu-spi's open alerts across Security's lanes; undefined when it holds none that were read. */
export function ownAlerts(security: SecurityPane | undefined) {
  if (!security?.read) return { label: "Alerts", n: "?", high: 0, unread: true } as const;
  const held = security.lanes.flatMap(({ byRepository }) =>
    byRepository.rows.filter(
      ({ repository, alerts }) => repository === TEMPLATE_REPOSITORY && alerts.n > 0,
    ),
  );
  const unread = security.unread.some(({ repository }) => repository === TEMPLATE_REPOSITORY);
  if (!held.length)
    return unread ? ({ label: "Alerts", n: "?", high: 0, unread } as const) : undefined;
  const n = held.reduce((sum, { alerts }) => sum + alerts.n, 0);
  const atLeast = unread || held.some(({ alerts, read }) => alerts.atLeast || !read);
  const tools = new Set(
    held.flatMap(({ rules }) => rules.map(({ key }) => /^[^:]+:code:([^:]+):/.exec(key)?.[1])),
  );
  const [tool] = tools;
  return {
    label: held.length === 1 && tools.size === 1 && tool ? `${tool} alerts` : "Alerts",
    n: atLeast ? `${n}+` : n,
    high: held.reduce((sum, row) => sum + row.high, 0),
    unread,
  };
}

/** Security, opened at osdu-spi's pile in By repository. */
export function openOwnAlerts() {
  navigate({ kind: "today", tab: "security" });
  setOpenSelection({ kind: "repository", id: TEMPLATE_REPOSITORY });
}

function Alerts({ security }: { security: SecurityPane | undefined }) {
  const alerts = ownAlerts(security);
  if (!alerts) return null;
  return (
    <Row
      data={{ "data-own": "alerts" }}
      icon="shield"
      where=""
      what={alerts.label}
      status={
        <Status
          pairs={[
            { n: alerts.n, word: "open" },
            ...(alerts.high ? [{ n: alerts.high, word: "high", tone: "bad" as const }] : []),
          ]}
          gap={alerts.unread ? "osdu-spi's alerts" : undefined}
        />
      }
      open={<PlaceLink label="Security" onOpen={openOwnAlerts} />}
    />
  );
}

/** osdu-spi's own rows in Overview's form: Blocked, To do, pending and Backlog, as core homes them. */
export function OwnWork({ snapshot }: { snapshot: ViewSnapshot }) {
  const visual = snapshot.briefing.places?.find(({ place }) => place === "engineering")?.visual;
  const runs = visual?.kind === "rollout" ? visual.runs : undefined;
  const state = runs?.state ?? "not-read";
  const gap = state === "not-read" || state === "partial";
  const alerts = ownAlerts(snapshot.security);
  return (
    <section className="template-own" aria-label="osdu-spi">
      <h2>osdu-spi</h2>
      <TodayTable
        snapshot={snapshot}
        home="engineering"
        calm={null}
        own={{}}
        backlog={
          (gap || alerts) && (
            <>
              <RunsGap runs={runs} />
              <Alerts security={snapshot.security} />
            </>
          )
        }
      />
    </section>
  );
}
