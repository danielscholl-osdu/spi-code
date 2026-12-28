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
// A quoted value ends at a quote escaped as deeply as the one that opened it.
const quoted = (mark: string, depth: string) =>
  String.raw`(?<${depth}>\\*)${mark}(?:[^${mark}\\]|(?!\k<${depth}>${mark})\\+${mark}?)*(?:\k<${depth}>${mark})?`;
const VALUE = String.raw`(?:${quoted('"', "double")}|${quoted("'", "single")}|(?!https?:\/\/)(?![A-Za-z]+:(?:\s|$))[^\s,;"'<>&]{8,})`;

/** Shapes that are a credential whole, with no label; the host adds them to the journal's own. */
export const tokenShapes: readonly RegExp[] = Object.freeze([
  /(?<=:\/\/)[^\s/@]+(?=@)/gu,
  /\beyJ[\w-]{8,}\.[\w-]+(?:\.[\w-]*)?/gu,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/gu,
  /gl(?:pat|oas|dt|rt|cbt|ft|imt|ptt|agent|soat|ffct|scim|wt)-[\w-]{16,}/giu,
]);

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
  /(-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----).*/gu,
]);

// Far past any length a reason is cut to; a line of a log can be megabytes long.
const SCANNED = 4096;

/** One line of plain text with its credentials masked. Redact before cutting, never after. */
export function redactReason(text: string): string {
  const whole = text.trim();
  // The scan's own cut drops the word it splits, even the only one.
  const scanned = whole.length > SCANNED
    ? whole.slice(0, SCANNED).replace(/(?<!\S)\S*$/, "").trimEnd() || "…"
    : whole;
  const line = redact(scanned.replace(/\s+/g, " "));
  // A label takes its whole value, so it goes before a shape can mask only part of one.
  const labelled = CREDENTIALS.reduce((safe, shape) => safe.replace(shape, `$1${REDACTED}`), line);
  return tokenShapes.reduce((safe, shape) => safe.replace(shape, REDACTED), labelled);
}
