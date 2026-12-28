// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { REDACTED, redact } from "../exec/redact.js";

/**
 * Log text as a reader sees it: no terminal sequences, control or invisible characters. A
 * credential split by one is whole again here, so text is redacted only after this.
 */
export function plainText(text: string): string {
  return text
    // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal sequences in job logs
    .replace(/\u001b\][^\u0007\u001b\n]*(?:\u0007|\u001b\\)?|(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b[ -/]*[0-~]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[^\P{C}\n\t]/gu, "");
}

const PASSWORD = "(?:pass(?:word|wd|phrase)|pwd)";
const SECRET = "(?:(?:secret|access|account|api|private|shared|client)[ _.-]?(?:access[ _.-]?)?key|" +
  "(?:client|shared)?[ _.-]?secret|shared[ _.-]?access[ _.-]?signature|token)";
const ASSIGNED = String.raw`(?:\\*["'])?\s*(?:=>|[:=])\s*`;
// Prose puts a colon after its next word, as in "failed to get token: AzureCLICredential: ERROR".
const VALUE = String.raw`(?:\\*"[^"]*"?|\\*'[^']*'?|(?!https?:\/\/)(?![A-Za-z]+:(?:\s|$))[^\s,;"'<>&]{8,})`;

// Each shape keeps its first group and masks the rest.
const CREDENTIALS: readonly RegExp[] = Object.freeze([
  // A password may hold spaces, so everything after its label goes.
  new RegExp(`(${PASSWORD}${ASSIGNED}).+`, "giu"),
  new RegExp(String.raw`((?:^|\s)--?[\w.-]*${PASSWORD}\s+).+`, "giu"),
  new RegExp(String.raw`(<[\w.:-]*${PASSWORD}[^<>]*(?<!\/)>).+`, "giu"),
  new RegExp(`(${SECRET}${ASSIGNED})${VALUE}`, "giu"),
  new RegExp(String.raw`((?:^|\s)--?[\w.-]*${SECRET}\s+)${VALUE}`, "giu"),
  new RegExp(String.raw`(<[\w.:-]*${SECRET}[^<>]*(?<!\/)>)[^<]+`, "giu"),
  /(\bsig(?:nature)?(?:=|%3D))[^\s&"'<>]+/giu,
  /(:\/\/)[^\s/@]+(?=@)/gu,
  /()\beyJ[\w-]{8,}\.[\w-]+(?:\.[\w-]*)?/gu,
  /(-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----).*/gu,
  /()\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/gu,
]);

// Far past any length a reason is cut to; a line of a log can be megabytes long.
const SCANNED = 4096;

/** One line of plain text with its credentials masked. Redact before cutting, never after. */
export function redactReason(text: string): string {
  const whole = text.trim();
  // The scan's own cut drops the word it splits.
  const scanned = whole.length > SCANNED ? whole.slice(0, SCANNED).replace(/\s\S*$/, "") : whole;
  const line = redact(scanned.replace(/\s+/g, " "));
  return CREDENTIALS.reduce((safe, shape) => safe.replace(shape, `$1${REDACTED}`), line);
}
