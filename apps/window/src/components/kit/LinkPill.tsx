// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Link, LinkKind } from "@spi-code/contracts";
import type { MouseEvent } from "react";
import { Octicon, type OcticonName } from "../icons/Octicon.js";
import "./kit.css";

export type LinkPillTone = "accent" | "work" | "upstream" | "muted";

const KINDS: Record<LinkKind, { icon?: OcticonName; tone: LinkPillTone }> = {
  pr: { icon: "pullRequest", tone: "accent" },
  issue: { icon: "issueOpened", tone: "work" },
  mr: { icon: "pullRequest", tone: "upstream" },
  commit: { icon: "gitCommit", tone: "muted" },
  compare: { icon: "gitCommit", tone: "muted" },
  run: { icon: "play", tone: "muted" },
  job: { icon: "play", tone: "muted" },
  deploy: { icon: "play", tone: "muted" },
  other: { tone: "muted" },
};

const numbered = (label: string, word: string, mark: "#" | "!") => {
  const n = label.match(mark === "#" ? /#(\d+)/ : /!(\d+)/)?.[1];
  return n ? `${word} ${mark}${n}` : word;
};

/** The pill's words, from the kind core sent and the number or hash in core's label; never from the URL. */
export function linkPillText(link: Link): string {
  switch (link.kind) {
    case "pr":
      return numbered(link.label, "PR", "#");
    case "issue":
      return numbered(link.label, "Issue", "#");
    case "mr":
      return numbered(link.label, "MR", "!");
    case "commit": {
      const sha = link.label.match(/\b[0-9a-f]{7,40}\b/)?.[0];
      return sha ? `Commit ${sha.slice(0, 7)}` : "Commit";
    }
    case "compare":
      return "Template change";
    case "run": {
      if (link.label === "CI run") return link.label;
      const workflow = link.label.match(/Sync (Upstream|Template)/)?.[0];
      return workflow ? `${workflow} run` : "Run";
    }
    case "job":
      return "Failed job";
    case "deploy":
      return link.label === "Deployment" ? link.label : "Deployments";
    default:
      return link.label;
  }
}

export interface LinkPillProps {
  link: Link;
  /** Words to show instead of the kind and number, where the place already names the object. */
  label?: string;
  /** Sit on the tone's surface at rest, for a pill on a neutral row. */
  filled?: boolean;
  /** Its accessible name, where the visible words leave out what the place knows; the label, where core gave shorter words. */
  accessibleName?: string;
  /** Its hover text, where the place may cut the visible words short; the URL otherwise. */
  title?: string;
}

/** An outlined pill that opens a link's source and does nothing else. */
export function LinkPill({ link, label, filled, accessibleName, title }: LinkPillProps) {
  const kind = link.kind ?? "other";
  const { icon, tone } = KINDS[kind];
  const name = accessibleName ?? (label === undefined && link.short ? link.label : undefined);
  const open = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    void window.spi?.openExternal(link.url);
  };
  return (
    <a
      className={`kit-link kit-link--${tone}`}
      data-kind={kind}
      {...(filled ? { "data-filled": "" } : {})}
      {...(name ? { "aria-label": name } : {})}
      href={link.url}
      title={title ?? link.url}
      onClick={open}
    >
      {icon && <Octicon name={icon} />}
      {label ?? link.short ?? linkPillText(link)}
      <span className="kit-link-out" aria-hidden="true">
        ↗
      </span>
    </a>
  );
}
