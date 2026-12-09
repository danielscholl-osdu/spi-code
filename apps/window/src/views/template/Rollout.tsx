// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { FocusItem, Link, TemplateProjection, ViewSnapshot } from "@spi-code/contracts";
import { Fragment, useCallback, useState } from "react";
import { setOpenSelection, useOpenSelection } from "../../app/navigation.js";
import { type OpenedContent, todayContent } from "../../components/opened-body/content.js";
import { placeMembers } from "../../components/place/members.js";
import { Popover } from "../../components/popover/Popover.js";
import "./rollout.css";

type Projection = TemplateProjection;
type Batch = Projection["batch"];
export type RolloutStage = Projection["forks"][number]["stage"];

/** Core's stages in the order the tab draws them, each with its word. */
const STAGES: Readonly<Record<RolloutStage, string>> = {
  "to-dispatch": "To dispatch",
  waiting: "Waiting",
  dispatching: "Dispatching",
  "pr-open": "PR open",
  checking: "Checking",
  "merged-verifying": "Merged · verifying",
  verified: "Verified",
  current: "Current",
  failed: "Failed",
  unread: "Not read",
};
const ORDER = Object.keys(STAGES) as RolloutStage[];

const PR_TARGET = { older: "older target", unread: "target not read" } as const;

export type Rung = {
  service: string;
  stage: RolloutStage;
  member: boolean;
  detail?: string | undefined;
  /** The open PR's target, when core read it as not the current one. */
  target?: string | undefined;
};

export type RolloutLadder = {
  target: string;
  commit?: string | undefined;
  rungs: Rung[];
  member?: FocusItem | undefined;
  projection?: Projection | undefined;
};

/** Forks the template has yet to reach, in a batch or waiting for one. */
const owed = (stage: RolloutStage) => stage === "to-dispatch" || stage === "waiting";

/**
 * Core's per-fork stages when the sweep carries them. An older sweep has only the generic slots:
 * merged is Sync Template's own merge result, and an occupied fork whose result was not read stays
 * not read.
 */
export function rolloutLadder({ briefing }: ViewSnapshot): RolloutLadder | undefined {
  const visual = briefing.places?.find(({ place }) => place === "engineering")?.visual;
  if (visual?.kind !== "rollout") return undefined;
  const item = [...briefing.focus, ...briefing.rest].find(({ id }) => id === "rollout");
  const member = item?.actor === "operator" ? item : undefined;
  const commit = item?.evidence.find(
    ({ kind, url }) => kind === "commit" && url.endsWith(`/commit/${visual.target}`),
  )?.url;
  const rung = (service: string, stage: RolloutStage, more: Partial<Rung> = {}): Rung => ({
    service,
    stage,
    member: owed(stage) && member !== undefined,
    ...more,
  });
  const { projection } = visual;
  if (projection) {
    const rungs = projection.forks.map(({ service, stage, detail, prTarget }) =>
      rung(service, stage, {
        ...(detail ? { detail } : {}),
        ...(prTarget && prTarget !== "current" ? { target: PR_TARGET[prTarget] } : {}),
      }),
    );
    return { target: visual.target, commit, rungs, member, projection };
  }
  const merged = new Set(
    (briefing.since?.rows.find(({ workflow }) => workflow === "template")?.slots ?? [])
      .filter(({ state }) => state === "done")
      .map(({ service }) => service),
  );
  const rungs = visual.slots.map(({ service, state }) =>
    rung(
      service,
      state === "done"
        ? "verified"
        : state === "occupied" && merged.has(service)
          ? "merged-verifying"
          : state === "empty"
            ? "to-dispatch"
            : state === "broken"
              ? "failed"
              : "unread",
    ),
  );
  return { target: visual.target, commit, rungs, member };
}

function rungContent(snapshot: ViewSnapshot, ladder: RolloutLadder, rung: Rung): OpenedContent {
  const { service, stage } = rung;
  const place = {
    label: `Template › Rollout › ${service}`,
    destination: { kind: "engineering-system" } as const,
    selection: { kind: "rung", id: service },
  };
  const items = [...snapshot.briefing.focus, ...snapshot.briefing.rest];
  const dispatch = placeMembers(snapshot, "engineering").find(
    ({ member }) => member.id === "rollout",
  );
  const change = items
    .find(({ id }) => id === "rollout")
    ?.evidence.find(({ kind, url }) => kind === "compare" && url.endsWith(ladder.target));
  const templateChange = change && { ...change, label: "Template change" };
  if (owed(stage) && dispatch) {
    const content = todayContent({ ...dispatch, items, place });
    const forks = ladder.rungs.filter(({ stage }) => owed(stage)).map(({ service }) => service);
    return {
      ...content,
      title: dispatch.line.headline,
      cause: `${content.cause ? `${content.cause} ` : ""}The template hasn't reached ${forks.length} forks: ${forks.join(", ")}.`,
      ...(templateChange ? { primary: templateChange, links: [templateChange] } : {}),
    };
  }
  const slot = snapshot.briefing.since?.rows
    .find(({ workflow }) => workflow === "template")
    ?.slots.find((slot) => slot.service === service);
  const run = snapshot.services
    ?.find((row) => row.service === service)
    ?.runs.filter(({ workflow }) => workflow === "Sync Template")
    .sort((a, b) => b.time.localeCompare(a.time))[0];
  const source: Link | undefined = run && { kind: "run", label: "Sync Template run", url: run.url };
  return {
    title: `${service}: template ${ladder.target.slice(0, 7)} ${STAGES[stage].toLowerCase()}`,
    place,
    subject: null,
    cause: `What SPI Code read: ${slot?.text ?? "No Sync Template result was read."}${stage === "merged-verifying" ? " Verification of the new template on main has not been read as green yet." : ""}`,
    ...(source ? { primary: source } : templateChange ? { primary: templateChange } : {}),
    links: [...(source ? [source] : []), ...(templateChange ? [templateChange] : [])],
  };
}

const forksWord = (n: number) => `${n} ${n === 1 ? "fork" : "forks"}`;

/** The batch Sync all forks would send, as core names it; an operation takes no space until it can be sent. */
function BatchLine({ batch }: { batch: Batch }) {
  const head =
    batch.state === "ready"
      ? `Next batch: ${forksWord(batch.count)}`
      : batch.state === "held"
        ? `Next batch held: ${forksWord(batch.count)}`
        : "No batch to dispatch";
  const notes = [
    ["label", batch.state !== "unavailable" && batch.label],
    ["reason", batch.state !== "ready" && batch.reason],
    ["unread", !!batch.unreadTargets && `${batch.unreadTargets} not read`],
    ["excluded", !!batch.excludedUnread && `${forksWord(batch.excludedUnread)} not read, left out`],
  ].filter((note): note is [string, string] => !!note[1]);
  return (
    <p
      className="rollout-batch"
      data-state={batch.state}
      {...(batch.targets.length ? { title: batch.targets.join(", ") } : {})}
    >
      <strong>{head}</strong>
      {notes.map(([field, note]) => (
        <span key={field} data-field={field}>
          {note}
        </span>
      ))}
    </p>
  );
}

type Distance = { behind?: number; services: string[] };

type Position = { key: string; group: number; marker?: string; distances: Distance[] };

/** Forks bucketed by how far behind core read each one, nearest first and unread last. */
function byDistance(services: string[], forks: Projection["forks"]): Distance[] {
  const by = new Map<number | undefined, string[]>();
  for (const service of services) {
    const n = forks.find((fork) => fork.service === service)?.behind;
    by.set(n, [...(by.get(n) ?? []), service]);
  }
  return [...by.entries()]
    .sort(([a], [b]) => (a ?? Number.POSITIVE_INFINITY) - (b ?? Number.POSITIVE_INFINITY))
    .map(([n, services]) => ({ ...(n !== undefined ? { behind: n } : {}), services }));
}

/**
 * Core's groups by the proved marker, each fork at its own distance; forks with no marker fall
 * apart by how far behind core read them.
 */
export function positions({ groups, forks }: Projection): Position[] {
  return groups.flatMap(({ adopted, services }, group): Position[] => {
    const distances = byDistance(services, forks);
    if (adopted) return [{ key: `marker:${adopted}`, group, marker: adopted, distances }];
    return distances.map((distance) => ({
      key: `behind:${distance.behind ?? "unread"}`,
      group,
      distances: [distance],
    }));
  });
}

const sameCommit = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

function distanceWords(behind: number | undefined, marker: string | undefined) {
  if (behind === undefined) return marker ? "distance not read" : "";
  return behind === 0 ? "on the head" : `${behind} behind`;
}

function Positions({ projection, target }: { projection: Projection; target: string }) {
  const rows = positions(projection);
  if (!rows.length) return null;
  return (
    <section className="rollout-positions" aria-label="Where each fork's template is">
      <h3>Where each fork's template is</h3>
      <ul>
        {rows.map(({ key, group, marker, distances }) => (
          <li key={key} className="rollout-position" data-group={group} data-marker={marker}>
            <span className="rollout-position-marker">
              {marker ? (
                <>
                  <code>{marker.slice(0, 7)}</code>
                  {sameCommit(marker, target) && <span> head</span>}
                </>
              ) : distances[0]?.behind !== undefined ? (
                "marker not read"
              ) : (
                "not read"
              )}
            </span>
            {distances.map(({ behind, services }) => (
              <Fragment key={behind ?? "unread"}>
                <span
                  className="rollout-position-behind"
                  data-tone={behind === 0 ? "ok" : behind !== undefined ? "warn" : undefined}
                >
                  {distanceWords(behind, marker)}
                </span>
                <span className="rollout-position-forks" data-behind={behind}>
                  {services.map((service) => (
                    <span key={service} data-fork={service}>
                      {service}
                    </span>
                  ))}
                </span>
              </Fragment>
            ))}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function Rollout({ ladder, snapshot }: { ladder: RolloutLadder; snapshot: ViewSnapshot }) {
  const marked = useOpenSelection();
  const selected =
    marked?.kind === "rung"
      ? marked.id
      : marked?.kind === "item" && marked.id === "rollout"
        ? ladder.rungs.find(({ member }) => member)?.service
        : undefined;
  const rung = ladder.rungs.find(({ service }) => service === selected);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const close = useCallback(() => setOpenSelection(null), []);
  const short = ladder.target.slice(0, 7);
  const dotted = ladder.rungs.filter(({ member }) => member).length;
  const batch = ladder.projection?.batch;
  const stages = ORDER.flatMap((stage) => {
    const rungs = ladder.rungs.filter((rung) => rung.stage === stage);
    return rungs.length ? [{ stage, rungs }] : [];
  });
  const batchBox = batch && stages.some(({ stage }) => stage === "to-dispatch");
  return (
    <section className="rollout" aria-label="Rollout">
      <h2 className="rollout-title">
        Rollout of osdu-spi{" "}
        {ladder.commit ? (
          <button
            type="button"
            className="rollout-commit"
            onClick={() => ladder.commit && void window.spi.openExternal(ladder.commit)}
          >
            commit {short} ↗
          </button>
        ) : (
          <span className="rollout-commit">commit {short}</span>
        )}
      </h2>
      <div className="rollout-stages">
        {stages.map(({ stage, rungs }) => (
          <div key={stage} className="rollout-stage" data-stage={stage}>
            <h3>
              <span className="rollout-stage-word">{STAGES[stage]}</span>
              <span className="rollout-stage-count">{rungs.length}</span>
            </h3>
            <ul className="rollout-ladder">
              {rungs.map(({ service, detail, target, member }) => (
                <li
                  key={service}
                  className="rollout-rung"
                  data-stage={stage}
                  data-member={member || undefined}
                >
                  <button
                    ref={selected === service ? setAnchor : undefined}
                    type="button"
                    data-rung={service}
                    data-stage={stage}
                    aria-label={[
                      `${service}: ${STAGES[stage].toLowerCase()}`,
                      detail,
                      target,
                      member && "on Today",
                    ]
                      .filter(Boolean)
                      .join(", ")}
                    aria-haspopup="dialog"
                    aria-expanded={selected === service}
                    data-member-marked={
                      (member && marked?.kind === "item" && marked.id === "rollout") || undefined
                    }
                    data-selected={selected === service || undefined}
                    onClick={() =>
                      setOpenSelection(selected === service ? null : { kind: "rung", id: service })
                    }
                  >
                    <b>{service}</b>
                    {detail && (
                      <span className="rollout-note" data-field="detail">
                        {detail}
                      </span>
                    )}
                    {target && (
                      <span className="rollout-note" data-field="pr-target">
                        {target}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
            {stage === "to-dispatch" && batch && <BatchLine batch={batch} />}
          </div>
        ))}
      </div>
      {batch && !batchBox && <BatchLine batch={batch} />}
      {dotted > 0 && (
        <p className="rollout-member">
          on Today: the {dotted} {dotted === 1 ? "fork" : "forks"} the template hasn't reached
        </p>
      )}
      {ladder.projection && <Positions projection={ladder.projection} target={ladder.target} />}
      {rung && marked && anchor?.isConnected && anchor.dataset.rung === rung.service && (
        <Popover
          anchor={anchor}
          selection={marked}
          content={rungContent(snapshot, ladder, rung)}
          onClose={close}
        />
      )}
    </section>
  );
}
