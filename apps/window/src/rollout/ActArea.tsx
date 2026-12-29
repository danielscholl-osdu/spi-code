// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutPage } from "@spi-code/contracts";
import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useNow } from "../components/evidence/useNow.js";
import { Icon } from "../components/icons/Icon.js";
import type { Act, ActButton } from "./act.js";
import { sendRollout } from "./command.js";

const PAST = 0.85;

/** Approves when dragged across or on Enter; a plain click nudges the handle to show that it slides. */
function Slide({ label, onDone }: { label: string; onDone(byKey: boolean): void }) {
  const handle = useRef<HTMLSpanElement>(null);
  const drag = useRef<{ from: number; by: number; done: typeof onDone } | null>(null);
  const move = (by: number) => {
    if (handle.current) handle.current.style.translate = `${by}px`;
  };
  const room = (event: PointerEvent<HTMLButtonElement>) =>
    Math.max(1, event.currentTarget.offsetWidth - (handle.current?.offsetWidth ?? 0) - 8);
  return (
    <button
      type="button"
      className="rp-slide"
      data-rollout-act="slide"
      aria-description="Slide across, or press Enter"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        drag.current = { from: event.clientX, by: 0, done: onDone };
        event.currentTarget.setPointerCapture?.(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (!drag.current) return;
        drag.current.by = Math.max(0, Math.min(room(event), event.clientX - drag.current.from));
        move(drag.current.by);
      }}
      onPointerCancel={() => {
        drag.current = null;
        move(0);
      }}
      onPointerUp={(event) => {
        const held = drag.current;
        drag.current = null;
        if (!held) return;
        move(0);
        if (held.by >= room(event) * PAST) held.done(false);
        else if (held.by < 4)
          handle.current?.animate?.(
            [{ translate: "0" }, { translate: "28px" }, { translate: "0" }],
            {
              duration: 420,
              easing: "ease-out",
            },
          );
      }}
      onKeyDown={(event: KeyboardEvent) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        if (!event.repeat) onDone(true);
      }}
    >
      <span ref={handle} className="rp-slide-handle" aria-hidden="true">
        <Icon name="arrowR" size={18} />
      </span>
      <span>{label}</span>
    </button>
  );
}

const bare = (label: string) => label.replace(/\s*↗$/u, "");

function Button({ button, onSend }: { button: ActButton; onSend(byKey: boolean): void }) {
  if (button.look === "slide" && "command" in button)
    return <Slide label={button.label} onDone={onSend} />;
  const link = "url" in button;
  return (
    <button
      type="button"
      className="rp-button"
      data-look={button.look}
      data-rollout-act={link ? "open" : "press"}
      disabled={"off" in button}
      onClick={(event) => {
        const byKey = event.detail === 0;
        if (!byKey) event.currentTarget.blur();
        if (link) void window.spi?.openExternal(button.url);
        else onSend(byKey);
      }}
    >
      {button.again && <Icon name="refresh" size={15} stroke={2.25} />}
      {link ? bare(button.label) : button.label}
      {link && <Icon name="external" size={13} />}
    </button>
  );
}

/** A value kept as it was while the pointer or the focus is on it. */
type Kept<T> = { value: T; own: string };

/**
 * The top right of the card. While the pointer or the focus is on it a read changes nothing a press
 * could hit; after a press only its Undo and its words appear there until both have left.
 */
export function ActArea({
  act: live,
  own,
  onLost,
}: {
  act: Act;
  /** What the person has selected; their own change is followed at once. */
  own: string;
  /** The control with the focus went away and nothing here replaces it. */
  onLost(): void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [on, setOn] = useState({ pointer: false, focus: false });
  const [kept, setKept] = useState<Kept<Act> | null>(null);
  const inside = on.pointer || on.focus;
  const until = live.undo && Date.parse(live.undo.until);
  const now = useNow(until ? 1000 : 60_000, until);
  const left = until ? Math.ceil((until - now) / 1000) : 0;
  const act: Act = { ...live, buttons: live.undo ? [] : live.buttons };
  const keep = () => setKept(act.buttons.length ? { value: act, own } : null);
  if (inside && kept && kept.own !== own) keep();
  const shown = !inside ? act : kept?.own === own ? kept.value : { ...act, buttons: [] };
  const undoing = shown.undo && left > 0;

  const enter = (by: "pointer" | "focus") => {
    if (!inside) keep();
    setOn((was) => ({ ...was, [by]: true }));
  };

  // React tells of no leave when a read removes the button under the pointer.
  const pointer = on.pointer;
  useEffect(() => {
    if (!pointer) return;
    const out = () => setOn((was) => ({ ...was, pointer: false }));
    const over = (event: Event) => {
      if (event.target instanceof Node && !box.current?.contains(event.target)) out();
    };
    const page = document.documentElement;
    document.addEventListener("pointerover", over);
    page.addEventListener("pointerleave", out);
    return () => {
      document.removeEventListener("pointerover", over);
      page.removeEventListener("pointerleave", out);
    };
  }, [pointer]);

  // Emptied by a press, it would shrink from under the pointer and let the next button in.
  useLayoutEffect(() => {
    const { current } = box;
    if (!current) return;
    current.style.minWidth = inside ? `${current.offsetWidth}px` : "";
    current.style.minHeight = inside ? `${current.offsetHeight}px` : "";
  });

  const focused = useRef<Element | null>(null);
  focused.current = document.activeElement;
  useLayoutEffect(() => {
    const before = focused.current;
    const undo = box.current?.querySelector<HTMLElement>("[data-rollout-act=undo]");
    if (document.activeElement === box.current) return undo?.focus();
    if (before?.isConnected || !(before instanceof HTMLElement) || !before.dataset.rolloutAct)
      return;
    if (undo) undo.focus();
    else if (before.dataset.rolloutAct !== "undo") box.current?.focus();
    else {
      setOn((was) => ({ ...was, focus: false }));
      onLost();
    }
  });

  const send = (button: ActButton) => (byKey: boolean) => {
    if (!("command" in button)) return;
    setKept(null);
    if (!byKey && document.activeElement instanceof HTMLElement) document.activeElement.blur();
    sendRollout(button.command);
  };
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: it only watches for the pointer and the focus
    <div
      ref={box}
      className="rp-act"
      tabIndex={-1}
      onPointerEnter={() => enter("pointer")}
      onFocus={() => enter("focus")}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          setOn((was) => ({ ...was, focus: false }));
      }}
    >
      {shown.words && <span className="rp-words">{shown.words}</span>}
      {undoing && (
        <button
          type="button"
          className="rp-button"
          data-look="quiet"
          data-rollout-act="undo"
          onClick={(event) => {
            if (event.detail !== 0) event.currentTarget.blur();
            sendRollout({ type: "undo" });
          }}
        >
          Undo <span className="rp-left">{left}</span>
        </button>
      )}
      {shown.buttons.map((button) => (
        <Button key={`${button.look} ${button.label}`} button={button} onSend={send(button)} />
      ))}
    </div>
  );
}

const sameAuto = (a: RolloutPage["auto"], b: RolloutPage["auto"]) =>
  a.on === b.on && a.stopped === b.stopped;

/** The Auto switch at the end of the top row; a press on a stopped one carries on. */
export function AutoSwitch({ auto, target }: { auto: RolloutPage["auto"]; target: string }) {
  const [held, setHeld] = useState<{ was: RolloutPage["auto"]; pressed?: boolean } | null>(null);
  if (held?.pressed && !sameAuto(held.was, auto)) setHeld({ was: auto });
  const { on, stopped } = held && !held.pressed ? held.was : auto;
  const hold = () => setHeld((was) => was ?? { was: auto });
  const words: ReactNode = on && stopped ? "Auto stopped" : "Auto";
  return (
    <button
      type="button"
      role="switch"
      className="rp-auto"
      aria-checked={on}
      data-stopped={(on && stopped) || undefined}
      onPointerEnter={hold}
      onPointerLeave={() => setHeld(null)}
      onFocus={hold}
      onBlur={() => setHeld(null)}
      onClick={() => {
        setHeld((was) => was && { was: auto, pressed: true });
        sendRollout({ type: "auto", target, on: !on || Boolean(stopped) });
      }}
    >
      <span className="rp-auto-track" aria-hidden="true" />
      {words}
    </button>
  );
}
