// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutPage } from "@spi-code/contracts";
import {
  type KeyboardEvent,
  type PointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useNow } from "../components/evidence/useNow.js";
import { Icon } from "../components/icons/Icon.js";
import type { ActButton } from "./act.js";
import { sendRollout } from "./command.js";
import type { useHold } from "./hold.js";

const PAST = 0.85;

/**
 * Approves when dragged across, on Enter, or on a click no pointer made; a pointer's click nudges the
 * handle to show that it slides. One slide belongs to the pointer that began it.
 */
function Slide({
  label,
  onStart,
  onEnd,
  onDone,
}: {
  label: string;
  onStart(): void;
  onEnd(): void;
  onDone(byKey: boolean): void;
}) {
  const handle = useRef<HTMLSpanElement>(null);
  const drag = useRef<{ pointer: number; from: number; by: number; done: typeof onDone } | null>(
    null,
  );
  const move = (by: number) => {
    if (handle.current) handle.current.style.translate = `${by}px`;
  };
  const room = (event: PointerEvent<HTMLButtonElement>) =>
    Math.max(1, event.currentTarget.offsetWidth - (handle.current?.offsetWidth ?? 0) - 8);
  /** The slide this pointer began, now over. */
  const end = (event: PointerEvent) => {
    const held = drag.current;
    if (held?.pointer !== event.pointerId) return undefined;
    drag.current = null;
    move(0);
    onEnd();
    return held;
  };
  return (
    <button
      type="button"
      className="rp-slide"
      data-rollout-act="slide"
      aria-description="Slide across, or press Enter"
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current) return;
        drag.current = { pointer: event.pointerId, from: event.clientX, by: 0, done: onDone };
        onStart();
        event.currentTarget.setPointerCapture?.(event.pointerId);
      }}
      onPointerMove={(event) => {
        const held = drag.current;
        if (held?.pointer !== event.pointerId) return;
        held.by = Math.max(0, Math.min(room(event), event.clientX - held.from));
        move(held.by);
      }}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onPointerUp={(event) => {
        const held = end(event);
        if (!held) return;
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
      onKeyUp={(event: KeyboardEvent) => {
        if (event.key === " ") event.preventDefault();
      }}
      onClick={({ detail, nativeEvent }) => {
        const by = "pointerType" in nativeEvent && nativeEvent.pointerType;
        if (detail === 0 && !by) onDone(true);
      }}
    >
      <span ref={handle} className="rp-slide-handle" aria-hidden="true">
        <Icon name="arrowR" size={18} />
      </span>
      <span>{label}</span>
    </button>
  );
}

type Hold = ReturnType<typeof useHold>;

export const bare = (label: string) => label.replace(/\s*↗$/u, "");

function Button({
  button,
  hold,
  onSend,
}: {
  button: ActButton;
  hold: Hold;
  onSend(byKey: boolean): void;
}) {
  if (button.look === "slide" && "command" in button)
    return (
      <Slide label={button.label} onStart={hold.startSlide} onEnd={hold.endSlide} onDone={onSend} />
    );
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

/** The top right of the card: what can be done now with the forks chosen, or what a press is doing. */
export function ActArea({
  hold,
  onLost,
}: {
  hold: Hold;
  /** The control with the focus went away and nothing here replaces it. */
  onLost(): void;
}) {
  const { act, inside, enter, leave } = hold;
  const box = useRef<HTMLDivElement>(null);
  const [on, setOn] = useState(false);
  const until = act.undo && Date.parse(act.undo.until);
  const now = useNow(until ? 1000 : 60_000, until);
  const left = until ? Math.ceil((until - now) / 1000) : 0;

  // React tells of no leave when a read removes the button under the pointer.
  const out = useRef(leave);
  out.current = leave;
  useEffect(() => {
    if (!on) return;
    const gone = () => {
      setOn(false);
      out.current("pointer");
    };
    const over = (event: Event) => {
      if (event.target instanceof Node && !box.current?.contains(event.target)) gone();
    };
    const page = document.documentElement;
    document.addEventListener("pointerover", over);
    page.addEventListener("pointerleave", gone);
    return () => {
      document.removeEventListener("pointerover", over);
      page.removeEventListener("pointerleave", gone);
    };
  }, [on]);

  // Emptied by a press, it would shrink from under the pointer and let the next button in.
  useLayoutEffect(() => {
    const { current } = box;
    if (!current) return;
    current.style.minWidth = inside ? `${current.offsetWidth}px` : "";
    current.style.minHeight = inside ? `${current.offsetHeight}px` : "";
  });

  const focused = useRef<Element | null>(null);
  focused.current = document.activeElement;
  /** A press took the focused button away, and its Undo is on the way. */
  const awaiting = useRef(false);
  useLayoutEffect(() => {
    const before = focused.current;
    const undo = box.current?.querySelector<HTMLElement>("[data-rollout-act=undo]");
    if (undo) awaiting.current = false;
    if (document.activeElement === box.current) return undo?.focus();
    if (before?.isConnected || !(before instanceof HTMLElement) || !before.dataset.rolloutAct)
      return;
    const next =
      undo ?? box.current?.querySelector<HTMLElement>("[data-rollout-act]:not([disabled])");
    if (next) next.focus();
    else if (awaiting.current) box.current?.focus();
    else {
      leave("focus");
      onLost();
    }
  });

  const send = (button: ActButton) => (byKey: boolean) => {
    awaiting.current = byKey;
    if (!byKey && document.activeElement instanceof HTMLElement) document.activeElement.blur();
    hold.send(button);
  };
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: it only watches for the pointer and the focus
    <div
      ref={box}
      className="rp-act"
      tabIndex={-1}
      onPointerEnter={() => {
        setOn(true);
        enter("pointer");
      }}
      onFocus={(event) => {
        // A click on a button that is off lands the focus here, which is on no control.
        if (event.target !== event.currentTarget || awaiting.current) enter("focus");
      }}
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        awaiting.current = false;
        leave("focus");
      }}
    >
      {act.words && <span className="rp-words">{act.words}</span>}
      {act.undo && left > 0 && (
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
      {act.buttons.map((button) => (
        <Button
          key={`${button.look} ${button.label}`}
          button={button}
          hold={hold}
          onSend={send(button)}
        />
      ))}
    </div>
  );
}

const sameAuto = (a: RolloutPage["auto"], b: RolloutPage["auto"]) =>
  a.on === b.on && a.stopped === b.stopped;

/**
 * The Auto switch at the end of the top row; a press on a stopped one carries on. Under the pointer
 * or the focus it keeps its words, and a press does what they say.
 */
export function AutoSwitch({ auto, target }: { auto: RolloutPage["auto"]; target: string }) {
  const [on, setOn] = useState({ pointer: false, focus: false });
  const [held, setHeld] = useState<{ was: RolloutPage["auto"]; pressed?: boolean } | null>(null);
  const inside = on.pointer || on.focus;
  if (held && !inside) setHeld(null);
  else if (held?.pressed && !sameAuto(held.was, auto)) setHeld({ was: auto });
  const shown = inside && held && !held.pressed ? held.was : auto;
  const stopped = shown.on && Boolean(shown.stopped);
  const enter = (by: "pointer" | "focus") => {
    if (!inside) setHeld({ was: auto });
    setOn((was) => ({ ...was, [by]: true }));
  };
  const leave = (by: "pointer" | "focus") => setOn((was) => ({ ...was, [by]: false }));
  return (
    <button
      type="button"
      role="switch"
      className="rp-auto"
      aria-checked={shown.on}
      data-stopped={stopped || undefined}
      onPointerEnter={() => enter("pointer")}
      onPointerLeave={() => leave("pointer")}
      onFocus={() => enter("focus")}
      onBlur={() => leave("focus")}
      onClick={(event) => {
        // Kept, the focus would hold these words for as long as Auto runs.
        if (event.detail !== 0) event.currentTarget.blur();
        setHeld((was) => was && { was: auto, pressed: true });
        sendRollout({ type: "auto", target, on: !shown.on || stopped });
      }}
    >
      <span className="rp-auto-track" aria-hidden="true" />
      {stopped ? "Auto stopped" : "Auto"}
    </button>
  );
}
