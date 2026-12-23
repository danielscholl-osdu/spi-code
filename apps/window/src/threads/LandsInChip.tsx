// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { CHOICE_NOTES, LANDS_IN_LABELS, type LandsInChipProps } from "./lands-in.js";
import { Spinner } from "./parts.js";

export function LandsInChip({ words, tip, choices, value, onChange, starting }: LandsInChipProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const menu = useId();
  useEffect(() => {
    if (!open) return;
    root.current
      ?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')
      ?.focus();
    const close = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);
  const onKeyDown = (event: KeyboardEvent) => {
    if (!open) return;
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      root.current?.querySelector<HTMLElement>("button")?.focus();
    } else if (step) {
      event.preventDefault();
      const items = [
        ...(root.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? []),
      ];
      const at = items.indexOf(document.activeElement as HTMLElement);
      items[(at + step + items.length) % items.length]?.focus();
    }
  };
  const shown = (
    <>
      Lands in <span>{words}</span>
      {starting && <Spinner size={12} />}
    </>
  );
  if (!choices || starting)
    return (
      <span className="thread-lands-in-chip" title={tip}>
        {shown}
      </span>
    );
  return (
    <span ref={root} className="thread-lands-in">
      <button
        type="button"
        className="thread-lands-in-chip"
        title={tip}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menu : undefined}
        onClick={() => setOpen((next) => !next)}
        onKeyDown={onKeyDown}
      >
        {shown}
        <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div
          id={menu}
          role="menu"
          tabIndex={-1}
          className="thread-menu"
          aria-label="Lands in"
          onKeyDown={onKeyDown}
        >
          {choices.map((choice) => (
            <button
              key={choice}
              type="button"
              role="menuitemradio"
              aria-checked={choice === value}
              onClick={() => {
                setOpen(false);
                if (choice !== value) onChange?.(choice);
              }}
            >
              <span>{LANDS_IN_LABELS[choice]}</span>
              <small>{CHOICE_NOTES[choice]}</small>
            </button>
          ))}
        </div>
      )}
    </span>
  );
}
