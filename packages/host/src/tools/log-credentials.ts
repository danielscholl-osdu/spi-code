// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { stripVTControlCharacters } from "node:util";
import { REDACTION_MARKER } from "@spi-code/threads";

export interface LogRedactor {
  /** Masks host-known secrets and no credential shapes. */
  known(text: string): string;
  text(text: string): string;
}

const password = "pass(?:word|wd|phrase)";
const secret =
  "(?:secret(?:[ _-]?access)?(?:[ _-]?key)?|(?:access|account|api|private)[ _-]?key|token)";
const gap = "[ \\t]*";
const assigned = String.raw`(?:\\*["'])?${gap}(?:=>|[:=])${gap}`;
const rest = String.raw`[^\s,;})\]]*`;
const quoted = String.raw`(?:"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|\\+"(?:(?!\\+")[^\n])*(?:\\+")?)${rest}`;
// A repository id can end in "token" and be followed by the URL it fetched.
const url = String.raw`https?:\/\/`;
// "failed to get token: expected an empty error" is prose.
const prose = String.raw`(?<=token:[ \t]+)(?-i:[a-z]{8,15})[ \t]+\w`;
const long = String.raw`(?!${url}|${prose})\S{8,}`;
const xmlValue = String.raw`(?:<!\[CDATA\[(?:[^\]]|\](?!\]>))*(?:\]\]>)?|[^<]*(?=<\/)|.*)`;
const rule = (label: string, value: string) => new RegExp(`(${label})(?:${value})`, "gimu");

// No label needs a boundary before it, so cutting an excerpt cannot make a new match.
const rules = [
  rule(
    String.raw`^(?:\d{4}-\d\d-\d\dT[\d:.]+Z\s)?${gap}(?:\[\w+\]${gap})?(?:export |set )?["']?[\w.-]*${password}${assigned}`,
    ".+",
  ),
  rule(`${password}${assigned}`, String.raw`${quoted}|\S+`),
  rule(`${secret}${assigned}`, `${quoted}|${long}`),
  rule(String.raw`--?[\w-]{0,40}${password}[ \t]+`, String.raw`${quoted}|\S+`),
  rule(String.raw`--?[\w-]{0,40}${secret}[ \t]+`, `${quoted}|${long}`),
  rule(String.raw`<[\w.:-]*(?:${password}|${secret})(?:\s[^<>]*)?(?<!\/)>`, xmlValue),
  rule(
    String.raw`<name>\s*(?:[\w-]*token|[\w-]*key|authorization)\s*<\/name>[^<]*<value>`,
    xmlValue,
  ),
  rule("bearer[ \\t]+", `${quoted}|${long}`),
  rule("sig(?:nature)?(?:=|%3D)", String.raw`[^\s&"'<>]+`),
  rule(String.raw`:\/\/[^\s\/:@]{0,200}:`, String.raw`[^\s\/]+(?=@)`),
];

/**
 * Log text with its controls gone and its credentials masked. Shapes are matched only once the
 * controls are gone, since a control can split one; a known secret is also masked before that.
 */
export function cleanLogText(text: string, redact: LogRedactor): string {
  const plain = stripVTControlCharacters(redact.known(text))
    .replace(/\r\n/gu, "\n")
    .replace(/[^\P{C}\n\t]/gu, "");
  return rules.reduce(
    (safe, pattern) => safe.replace(pattern, `$1${REDACTION_MARKER}`),
    redact.text(plain),
  );
}
