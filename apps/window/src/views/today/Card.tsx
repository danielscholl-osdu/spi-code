// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Link } from "@spi-code/contracts";
import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { LinkPill } from "../../components/kit/LinkPill.js";
import { type Ask, AskAboutThis } from "../../threads/AskAboutThis.js";
import { RequestOwner } from "../../threads/RequestOwner.js";
import { ForkName } from "./parts.js";
import "./card.css";

/** One line of a card: a fork or a repository, its links, what they are and how old. */
export type CardLine = {
  key: string;
  fork?: string;
  name?: ReactNode;
  links: readonly Link[];
  what?: ReactNode;
  note?: ReactNode;
  data?: Readonly<Record<`data-${string}`, string | undefined>>;
};
export type CardGroup = { label?: string | undefined; lines: readonly CardLine[] };

/** An Escape one open card has handled, so every other open card closes on it too. */
const closing = new WeakSet<KeyboardEvent>();

/**
 * A row's trigger and the card it shows on hover, on keyboard focus and, pinned, on click. The card
 * stays while the pointer or focus is inside it; Escape or a press outside closes it.
 */
export function RowCard({
  trigger,
  name,
  pill = false,
  tone,
  lead,
  groups,
  foot,
  ask,
  services,
  above: asked = false,
  end = false,
  pullRequests = false,
}: {
  trigger: ReactNode;
  name: string;
  /** The trigger is a count pill, as "12 forks", rather than the row's own words. */
  pill?: boolean;
  tone?: "ok" | "bad" | "warn" | "work" | undefined;
  lead?: ReactNode;
  groups: readonly CardGroup[];
  foot?: ReactNode;
  ask?: Ask | null | undefined;
  services: ReadonlySet<string>;
  /** Opens upward, for rows low on the page; "room" picks the side with more, and scrolls past it. */
  above?: boolean | "room";
  /** Lines up with the trigger's right edge, for a trigger near the table's right. */
  end?: boolean;
  /** Its links are pull requests a thread may own. */
  pullRequests?: boolean;
}) {
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  // Escape or a press outside closes the card even while focus stays on its trigger, until the
  // pointer or focus enters again.
  const [dismissed, setDismissed] = useState(false);
  const open = pinned || (!dismissed && (hovered || focused));
  const [upward, setUpward] = useState(false);
  const above = asked === "room" ? upward : asked;
  const box = useRef<HTMLSpanElement>(null);
  const returning = useRef(false);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const down = (event: PointerEvent) => {
      if (box.current?.contains(event.target as Node)) return;
      setPinned(false);
      setDismissed(true);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || (event.defaultPrevented && !closing.has(event))) return;
      event.preventDefault();
      closing.add(event);
      setPinned(false);
      setDismissed(true);
      const at = document.activeElement;
      if (at && at !== document.body && !box.current?.contains(at)) return;
      returning.current = true;
      box.current?.querySelector<HTMLButtonElement>(".row-card-trigger")?.focus();
      returning.current = false;
    };
    document.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key);
    };
  }, [open]);
  useLayoutEffect(() => {
    const body = box.current?.querySelector<HTMLElement>(".row-card-body");
    if (!open || !body) return;
    const clear = () => {
      body.style.removeProperty("max-width");
      body.style.removeProperty("translate");
    };
    const list = asked === "room" ? body.querySelector<HTMLElement>(".row-card-scroll") : null;
    const fit = () => {
      clear();
      if (list && box.current) setUpward(fitRoom(box.current, list));
      fitInside(body);
    };
    fit();
    const pane = clipping(body);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(fit) : undefined;
    observer?.observe(pane ?? document.documentElement);
    window.addEventListener("resize", fit);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", fit);
      clear();
    };
  }, [open, asked]);
  const inside = (node: EventTarget | null) =>
    node instanceof Node && (box.current?.contains(node) ?? false);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: tracks hover and focus for the card; the trigger is the control
    <span
      ref={box}
      className="row-card"
      data-pinned={pinned || undefined}
      data-shown={open || undefined}
      data-above={above || undefined}
      data-end={end || undefined}
      onPointerEnter={() => {
        setHovered(true);
        setDismissed(false);
      }}
      onPointerLeave={() => setHovered(false)}
      onFocus={(event) => {
        setFocused(true);
        if (!returning.current && !inside(event.relatedTarget)) setDismissed(false);
      }}
      onBlur={(event) => {
        if (!inside(event.relatedTarget)) setFocused(false);
      }}
    >
      <button
        type="button"
        className={pill ? "row-card-trigger row-card-pill" : "row-card-trigger"}
        data-tone={tone}
        aria-expanded={open}
        aria-controls={id}
        aria-label={name}
        onClick={(event) => {
          event.stopPropagation();
          setDismissed(pinned);
          setPinned(!pinned);
        }}
      >
        {trigger}
      </button>
      {/* biome-ignore lint/a11y/useSemanticElements: a card of links, not form controls a fieldset would group */}
      <span className="row-card-body" id={id} role="group" aria-label={name}>
        {lead && <span className="row-card-lead">{lead}</span>}
        <Scrolled when={asked === "room"}>
          {groups.map((group, at) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a group is its place in core's order
            <span className="row-card-group" key={at}>
              {group.label && <span className="row-card-label">{group.label}</span>}
              {group.lines.map((line) => (
                <span className="row-card-line" key={line.key} data-fork={line.fork} {...line.data}>
                  <span className="row-card-name">
                    {line.name ?? (line.fork && <ForkName fork={line.fork} services={services} />)}
                  </span>
                  <span className="row-card-links">
                    {line.links.map((link) => (
                      <span className="row-card-link" key={link.url}>
                        <LinkPill link={link} />
                        {pullRequests && line.data?.["data-state"] !== "pending" && (
                          <RequestOwner url={link.url} compact />
                        )}
                      </span>
                    ))}
                  </span>
                  <span className="row-card-what">{line.what}</span>
                  <span className="row-card-note">{line.note}</span>
                </span>
              ))}
            </span>
          ))}
        </Scrolled>
        {(foot || ask) && (
          <span className="row-card-foot">
            <span>{foot}</span>
            {ask && <AskAboutThis ask={ask} />}
          </span>
        )}
      </span>
    </span>
  );
}

const Scrolled = ({ when, children }: { when: boolean; children: ReactNode }) =>
  when ? <span className="row-card-scroll">{children}</span> : children;

const MARGIN = 8;
/** What stands between a card's lines and its trigger: the gap, its border and its padding. */
const FRAME = 28;

/** Whether more room is above the trigger than below; the lines scroll in the room on that side. */
function fitRoom(trigger: HTMLElement, list: HTMLElement): boolean {
  const pane = clipping(trigger)?.getBoundingClientRect();
  const { top, bottom } = trigger.getBoundingClientRect();
  const over = top - Math.max(0, pane?.top ?? 0);
  const under = Math.min(window.innerHeight, pane?.bottom ?? window.innerHeight) - bottom;
  list.style.maxHeight = `${Math.max(120, Math.max(over, under) - FRAME - MARGIN)}px`;
  return over > under;
}

/** A card's nearest ancestor that clips and has a width, if any. */
function clipping(from: HTMLElement) {
  for (let node = from.parentElement; node; node = node.parentElement) {
    if (getComputedStyle(node).overflowX !== "visible") {
      const { left, right } = node.getBoundingClientRect();
      if (right > left) return node;
    }
  }
  return undefined;
}

/** The box a card must stay inside: its nearest ancestor that clips, else the window. */
function clipBounds(from: HTMLElement) {
  const pane = clipping(from)?.getBoundingClientRect();
  return pane
    ? { left: pane.left, right: pane.right }
    : { left: 0, right: document.documentElement.clientWidth || window.innerWidth };
}

/** Narrows a card to its pane and slides it back inside when it would cross an edge. */
function fitInside(body: HTMLElement) {
  const bounds = clipBounds(body);
  const room = bounds.right - bounds.left - 2 * MARGIN;
  if (room <= 0) return;
  body.style.maxWidth = `min(600px, ${room}px)`;
  const { left, right } = body.getBoundingClientRect();
  const shift =
    left < bounds.left + MARGIN
      ? bounds.left + MARGIN - left
      : right > bounds.right - MARGIN
        ? bounds.right - MARGIN - right
        : 0;
  if (shift) body.style.translate = `${Math.round(shift)}px 0`;
}
