// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Link } from "@spi-code/contracts";
import type { ReactNode } from "react";
import { Icon } from "../../components/icons/Icon.js";
import { LinkPill } from "../../components/kit/LinkPill.js";
import { plainTitle } from "../../text.js";
import type { Timeline as TimelineData } from "./projection.js";

type Node = TimelineData["nodes"][number];
type Group = Node["groups"][number];
type Tone = Group["tone"];

const TONE_WORD: Readonly<Record<Tone, string>> = {
  current: "current",
  behind: "behind",
  verifying: "verifying",
  failed: "failed",
};

const prLink = (pr: { number: number; url: string }): Link => ({
  kind: "pr",
  label: `PR #${pr.number}`,
  url: pr.url,
});

function nodeName(node: Node): string {
  const held = node.items.map(({ title, pr }) =>
    pr ? `PR #${pr.number} ${plainTitle(title)}` : plainTitle(title),
  );
  const lead =
    node.kind === "commit"
      ? `Commit ${node.label}`
      : node.kind === "release"
        ? `Release ${node.label}`
        : node.kind === "latest"
          ? node.tag
            ? `Latest, release ${node.tag}`
            : "Latest"
          : node.label;
  return held.length ? `${lead}: ${held.join("; ")}` : lead;
}

/** A trigger and the card it shows on hover and on keyboard focus; the card stays while the pointer is on it. */
function Hover({
  className,
  name,
  trigger,
  children,
  data,
}: {
  className: string;
  name: string;
  trigger: ReactNode;
  children: ReactNode;
  data?: Record<string, string | undefined> | undefined;
}) {
  return (
    <span className="tl-hover">
      <button type="button" className={className} aria-label={name} {...data}>
        {trigger}
      </button>
      {children && <span className="tl-card">{children}</span>}
    </span>
  );
}

function Items({ items }: { items: Node["items"] }) {
  return items.map(({ title, sha, pr, tag }, at) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: a node's changes keep core's order, and two may share a title
    <span className="tl-item" key={at} data-sha={sha}>
      {pr ? <LinkPill link={prLink(pr)} /> : sha && <code>{sha.slice(0, 7)}</code>}
      <span className="tl-item-title">{plainTitle(title)}</span>
      {tag && (
        <span className="tl-item-tag">
          <Icon name="tag" size={11} stroke={2.2} />
          {tag}
        </span>
      )}
    </span>
  ));
}

function GroupPill({ group }: { group: Group }) {
  const name = `${group.label}, ${TONE_WORD[group.tone]}: ${group.forks
    .map(({ service, sha }) => `${service} ${sha}`)
    .join(", ")}`;
  return (
    <Hover
      className="tl-group"
      name={name}
      trigger={group.label}
      data={{ "data-tone": group.tone }}
    >
      {group.forks.map(({ service, sha, link }) => (
        <span className="tl-fork" key={service} data-fork={service}>
          <i data-tone={group.tone} aria-hidden="true" />
          <span className="tl-fork-name">{service}</span>
          <code>{sha}</code>
          {link && <LinkPill link={link} />}
        </span>
      ))}
    </Hover>
  );
}

function Dot({ node }: { node: Node }) {
  if (node.kind === "release") return <Icon name="tag" size={12} stroke={2.2} />;
  if (node.kind === "fold") return <span aria-hidden="true">···</span>;
  if (node.kind === "latest" && node.tag)
    return (
      <span className="tl-dot-tag" aria-hidden="true">
        <Icon name="tag" size={11} stroke={2.4} />
      </span>
    );
  return null;
}

const SWATCHES: readonly { tone: Exclude<Tone, "current">; word: string }[] = [
  { tone: "behind", word: "behind" },
  { tone: "verifying", word: "verifying" },
  { tone: "failed", word: "failed" },
];

function Legend({ timeline }: { timeline: TimelineData }) {
  const tones = new Set(timeline.nodes.flatMap(({ groups }) => groups.map(({ tone }) => tone)));
  return (
    <ul className="tl-legend" aria-label="Legend">
      <li>
        <i className="tl-key" data-key="commit" aria-hidden="true" />
        commit
      </li>
      <li>
        <i className="tl-key" data-key="latest" aria-hidden="true" />
        latest
      </li>
      <li>
        <Icon name="tag" size={12} stroke={2.2} />
        release
      </li>
      {SWATCHES.filter(({ tone }) => tone === "behind" || tones.has(tone)).map(({ tone, word }) => (
        <li key={tone}>
          <i className="tl-key" data-key="group" data-tone={tone} aria-hidden="true" />
          {word}
        </li>
      ))}
      {timeline.notRead.length > 0 && (
        <li>
          <i className="tl-key" data-key="group" data-tone="not-read" aria-hidden="true" />
          not read
        </li>
      )}
    </ul>
  );
}

/** The commits that reach forks, the releases and latest, oldest first, with the forks each holds. */
export function Timeline({ timeline }: { timeline: TimelineData }) {
  const { nodes, notRead } = timeline;
  const unread = `${notRead.length} not read`;
  return (
    <section className="card template-timeline" aria-label="Timeline">
      <header className="template-card-head">
        <h2>Timeline</h2>
        <Legend timeline={timeline} />
      </header>
      {nodes.length > 0 && (
        <ol
          className="tl-line"
          style={{ gridTemplateColumns: `repeat(${nodes.length}, minmax(0, 1fr))` }}
        >
          {nodes.map((node, at) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a node is its place on the line
            <li className="tl-node" key={at} data-kind={node.kind} data-at={at}>
              <span className="tl-label">{node.kind !== "fold" && <span>{node.label}</span>}</span>
              <span className="tl-rail">
                <Hover
                  className="tl-dot"
                  name={nodeName(node)}
                  trigger={<Dot node={node} />}
                  data={node.kind === "fold" ? { title: node.label } : undefined}
                >
                  {node.items.length > 0 && <Items items={node.items} />}
                </Hover>
              </span>
              <span className="tl-groups">
                {node.groups.map((group) => (
                  <GroupPill group={group} key={`${group.tone}:${group.label}`} />
                ))}
              </span>
            </li>
          ))}
        </ol>
      )}
      {notRead.length > 0 && (
        <div className="tl-notread">
          <Hover
            className="tl-group"
            name={`${unread}: ${notRead.map(({ service, reason }) => `${service}, ${reason}`).join("; ")}`}
            trigger={unread}
            data={{ "data-tone": "not-read" }}
          >
            {notRead.map(({ service, reason }) => (
              <span className="tl-fork" key={service} data-fork={service}>
                <i data-tone="not-read" aria-hidden="true" />
                <span className="tl-fork-name">{service}</span>
                <span className="tl-fork-reason">{reason}</span>
              </span>
            ))}
          </Hover>
        </div>
      )}
    </section>
  );
}
