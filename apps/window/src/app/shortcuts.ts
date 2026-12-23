// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  pinUndoClaimsShortcut,
  releasePinUndoShortcut,
  undoPinChange,
} from "../store/pin-feedback.js";

/** macOS binds the window's shortcuts to ⌘; Windows binds the same letters to Ctrl. */
export function isMacPlatform(userAgent = navigator.userAgent): boolean {
  return /Mac|iPhone|iPad/.test(userAgent);
}

export function shortcutLabel(key: string, mac = isMacPlatform()): string {
  return mac ? `⌘${key.toUpperCase()}` : `Ctrl+${key.toUpperCase()}`;
}

export function ariaShortcut(key: string, mac = isMacPlatform()): string {
  return `${mac ? "Meta" : "Control"}+${key.toUpperCase()}`;
}

/** True while an IME is composing, or when the key lands in a field that takes typing. */
export function isTypingEvent(event: KeyboardEvent): boolean {
  if (event.isComposing || event.keyCode === 229) return true;
  const target = event.target;
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return (
    target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])") !==
    null
  );
}

export function matchesShortcut(event: KeyboardEvent, key: string, mac = isMacPlatform()): boolean {
  if (event.altKey || event.shiftKey) return false;
  if (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return false;
  return event.key.toLowerCase() === key.toLowerCase();
}

/** ⌘[ and ⌘] on macOS, Alt+← and Alt+→ on Windows: back and forward through the window's history. */
export function historyShortcut(
  event: Pick<KeyboardEvent, "altKey" | "shiftKey" | "metaKey" | "ctrlKey" | "key">,
  mac = isMacPlatform(),
): "back" | "forward" | null {
  if (event.shiftKey || event.ctrlKey) return null;
  if (mac ? !event.metaKey || event.altKey : !event.altKey || event.metaKey) return null;
  const [back, forward] = mac ? ["[", "]"] : ["ArrowLeft", "ArrowRight"];
  return event.key === back ? "back" : event.key === forward ? "forward" : null;
}

/** ⌘⇧ and a letter on macOS, Ctrl+Shift and the same letter on Windows. */
export function shiftShortcutLabel(key: string, mac = isMacPlatform()): string {
  return mac ? `⌘⇧${key.toUpperCase()}` : `Ctrl+Shift+${key.toUpperCase()}`;
}

export function ariaShiftShortcut(key: string, mac = isMacPlatform()): string {
  return `${mac ? "Meta" : "Control"}+Shift+${key.toUpperCase()}`;
}

export function matchesShiftShortcut(
  event: Pick<KeyboardEvent, "altKey" | "shiftKey" | "metaKey" | "ctrlKey" | "key">,
  key: string,
  mac = isMacPlatform(),
): boolean {
  if (event.altKey || !event.shiftKey) return false;
  if (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return false;
  return event.key.toLowerCase() === key.toLowerCase();
}

/** ⌥⌘ and a letter on macOS, Ctrl+Alt and the same letter on Windows. */
export function altShortcutLabel(key: string, mac = isMacPlatform()): string {
  return mac ? `⌥⌘${key.toUpperCase()}` : `Ctrl+Alt+${key.toUpperCase()}`;
}

export function ariaAltShortcut(key: string, mac = isMacPlatform()): string {
  return `${mac ? "Meta" : "Control"}+Alt+${key.toUpperCase()}`;
}

/** Read from the key's place, since Option changes the letter it types. */
export function matchesAltShortcut(
  event: Pick<KeyboardEvent, "altKey" | "shiftKey" | "metaKey" | "ctrlKey" | "code">,
  key: string,
  mac = isMacPlatform(),
): boolean {
  if (!event.altKey || event.shiftKey) return false;
  if (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return false;
  return event.code === `Key${key.toUpperCase()}`;
}

/** A fresh pin notice takes Undo even in Find, until another non-modifier key is pressed. */
export function listenPinUndo() {
  const onKey = (event: KeyboardEvent) => {
    if (["Meta", "Control", "Shift", "Alt"].includes(event.key)) return;
    if (
      !event.isComposing &&
      event.keyCode !== 229 &&
      matchesShortcut(event, "z") &&
      pinUndoClaimsShortcut()
    ) {
      event.preventDefault();
      event.stopImmediatePropagation();
      undoPinChange();
    } else releasePinUndoShortcut();
  };
  window.addEventListener("keydown", onKey, true);
  return () => window.removeEventListener("keydown", onKey, true);
}
