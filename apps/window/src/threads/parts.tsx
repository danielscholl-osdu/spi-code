// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useEffect, useState } from "react";
import { Icon } from "../components/icons/Icon.js";
import "./parts.css";

const COPIED_MS = 1500;

export function Spinner({ size = 13 }: { size?: number }) {
  return (
    <span className="thread-spin" aria-hidden="true">
      <Icon name="loader" size={size} />
    </span>
  );
}

/** Copy, which says so for a moment once the clipboard holds the text. */
export function CopyButton({
  text,
  label = "Copy",
  shown = "Copy",
}: {
  text: string;
  label?: string;
  /** The words it shows until the clipboard holds the text. */
  shown?: string;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      className="thread-quiet thread-copy"
      aria-label={copied ? "Copied" : label}
      onClick={() => {
        void window.spi?.writeClipboard?.(text).then((done) => setCopied(done));
      }}
    >
      {copied ? "Copied" : shown}
    </button>
  );
}

/** A pull or merge request, or a run, which opens on its forge. */
export function RequestPill({
  words,
  url,
  plain = false,
  onOpenLink,
}: {
  words: string;
  url: string;
  /** A run or a job, which has no request icon. */
  plain?: boolean;
  onOpenLink?: ((url: string) => void) | undefined;
}) {
  return (
    <a
      className="thread-pill"
      href={url}
      title={url}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onOpenLink?.(url);
      }}
    >
      {!plain && <Icon name="pr" size={12} />}
      {words} <span aria-hidden="true">↗</span>
    </a>
  );
}
