// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type {
  NextRelease,
  NextReleaseGroup,
  NextReleaseRow,
  ReleaseGate,
} from "@spi-code/contracts";
import { useState } from "react";
import { useStore } from "zustand";
import { navigate } from "../../app/navigation.js";
import { SectionEvidence } from "../../components/evidence/SectionEvidence.js";
import { Chip } from "../../components/kit/Chip.js";
import { LinkPill } from "../../components/kit/LinkPill.js";
import { isReading } from "../../components/sweep/words.js";
import { watchStore } from "../../store/watch.js";
import { Ago } from "../today/parts.js";
import { CutRelease } from "./CutRelease.js";
import "./releases.css";

const COLUMNS = ["Service", "What changes", "Next", "PR", "Opened"];
const WIDTHS = [150, undefined, 92, 134, 104];

export function Gate({ gate }: { gate: ReleaseGate }) {
  return (
    <span className="next-gate" data-tone={gate.tone}>
      {gate.text}
    </span>
  );
}

function Name({ row }: { row: NextReleaseRow }) {
  const { service } = row;
  return service ? (
    <button
      type="button"
      className="next-name"
      title={`Open ${row.name}`}
      onClick={() => navigate({ kind: "service", id: service })}
    >
      {row.name}
    </button>
  ) : (
    <span className="next-name">{row.name}</span>
  );
}

function Version({ row }: { row: NextReleaseRow }) {
  return (
    <span className="next-version">
      {row.next}
      {row.major && <Chip tone="warn" label="Major" text={`${row.next} is a new major version`} />}
    </span>
  );
}

function PullRequest({ row }: { row: NextReleaseRow }) {
  return (
    <>
      {row.pr.url && (
        <LinkPill
          link={{ url: row.pr.url, label: `PR #${row.pr.number}`, kind: "pr" }}
          accessibleName={`${row.name} PR #${row.pr.number}`}
        />
      )}
      {row.gate && <Gate gate={row.gate} />}
      {row.several && <Gate gate={{ text: row.several, tone: "warn" }} />}
    </>
  );
}

const rowKey = (row: NextReleaseRow) => `${row.repo}#${row.pr.number}`;

function Rows({
  group,
  pointer,
  head,
}: {
  group: NextReleaseGroup;
  pointer: string;
  head: boolean;
}) {
  return (
    <table className="next-table" aria-label={group.title}>
      <colgroup>
        {WIDTHS.map((width, index) => (
          <col key={COLUMNS[index]} style={{ width }} />
        ))}
      </colgroup>
      <thead className={head ? undefined : "visually-hidden"}>
        <tr>
          {COLUMNS.map((label) => (
            <th scope="col" key={label}>
              {label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {group.rows.map((row, index) => (
          <tr key={rowKey(row)} data-pointer={`${pointer}/rows/${index}`}>
            <th scope="row">
              <Name row={row} />
            </th>
            <td>
              {row.note && <div className="next-note">{row.note}</div>}
              {row.changes.map(({ text, breaking }) => (
                <div key={text}>
                  {breaking && <Chip tone="bad" label="Breaking" text="A breaking change" />} {text}
                </div>
              ))}
            </td>
            <td>
              <Version row={row} />
            </td>
            <td>
              <PullRequest row={row} />
            </td>
            <td>
              <Ago age={row.openedAt} since={row.openedAt} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Fold({ group, pointer }: { group: NextReleaseGroup; pointer: string }) {
  const [open, setOpen] = useState(false);
  const names = [...new Set(group.rows.map(({ name }) => name))].join(", ");
  return (
    <div className="next-fold">
      <div className="next-fold-line">
        <div>
          <div className="next-fold-names">{names}</div>
          <div className="next-fold-said">{group.sentence}</div>
          {group.waits && <div className="next-fold-waits">{group.waits}</div>}
        </div>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Hide PRs" : "Show PRs"}
        </button>
      </div>
      {open && (
        <ul aria-label={`${group.title} PRs`}>
          {group.rows.map((row, index) => (
            <li key={rowKey(row)} data-pointer={`${pointer}/rows/${index}`}>
              <Name row={row} />
              <Version row={row} />
              <span className="next-fold-pr">
                <PullRequest row={row} />
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Last({ last }: { last: NextRelease["last"] }) {
  return (
    <div className="next-last">
      <h2>{last.title}</h2>
      {last.detail && <span className="next-muted">{last.detail}</span>}
      {last.notes && <LinkPill link={{ url: last.notes, label: "Release notes" }} />}
      {last.bill && <LinkPill link={{ url: last.bill, label: "Bill of materials" }} />}
      {last.since && <p className="next-since">{last.since}</p>}
    </div>
  );
}

export default function Releases() {
  const snapshot = useStore(watchStore, (state) => state.snapshot?.body);
  const reading = useStore(watchStore, ({ progress }) => isReading(progress, "releases"));
  const next = snapshot?.releases.next;
  if (!snapshot || !next)
    return (
      <div className="releases" data-view-pane="releases">
        <p role="status">{reading ? "Reading releases…" : "Releases show after the next sweep."}</p>
      </div>
    );
  const headed = next.groups.find(({ sentence }) => sentence === undefined)?.id;
  return (
    <div className="releases" data-view-pane="releases">
      <SectionEvidence evidence={snapshot} prefixes={["/releases/next"]} />
      <div className="next-top">
        <Last last={next.last} />
        <CutRelease next={next} />
      </div>
      {next.count && (
        <div className="next-head">
          <h2>Next release</h2>
          <span className="next-muted">{next.count}</span>
        </div>
      )}
      {next.unread.map((sentence) => (
        <p key={sentence} className="next-unread">
          {sentence}
        </p>
      ))}
      {next.empty && <p className="next-empty">{next.empty}</p>}
      {next.groups.map((group, index) => {
        const pointer = `/releases/next/groups/${index}`;
        return (
          <section key={group.id} data-group={group.id} aria-label={group.title}>
            <h3>
              <i aria-hidden="true" />
              {group.title} <span>{group.rows.length}</span>
            </h3>
            {group.sentence === undefined ? (
              <Rows group={group} pointer={pointer} head={group.id === headed} />
            ) : (
              <Fold group={group} pointer={pointer} />
            )}
          </section>
        );
      })}
    </div>
  );
}
