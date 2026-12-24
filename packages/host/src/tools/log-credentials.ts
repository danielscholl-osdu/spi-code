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
const quoted = String.raw`"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?`;
// A shell word: quotes and backslash escapes can both hold a space.
const part = String.raw`(?:${quoted}|\\.?|[^\s\\"'])`;
const word = String.raw`(?:(?:${quoted}|\\+"(?:(?!\\+")[^\n])*(?:\\+")?)(?:(?![,;})\]])${part})*|${part}+)`;
// What an error says after "token:" or "Password:" instead of a value.
const complaint = String.raw`(?<=:[ \t]*)[ \t]*(?:authentication|authorization|expected|error|failed|failure|missing|required|expired|denied|rejected|incorrect|invalid|unauthorized|not (?:found|set|valid|required|provided|allowed|supported)|(?:must|cannot) be|could not|unable to)(?=[,.;:]?(?:\s|$))`;
// A parser names the token it met; a repository id ending in "token" precedes the URL it read.
const read = String.raw`(?<=token:[ \t]*)[ \t]*[^\w\s]{1,3}(?=\s|$)|https?:\/\/`;
const passwordValue = `(?!${complaint})${word}`;
const secretValue = `(?!${complaint}|${read})${word}`;
const stamp = String.raw`\d{4}-\d\d-\d\dT[\d:.]+Z`;
const cdata = String.raw`<!\[CDATA\[(?:[^\]]|\](?!\]>))*`;
/** An element's whole value, over lines and CDATA; without its end tag, what follows on this line or the next. */
const element = String.raw`(?:[^<]|${cdata}\]\]>|<!--(?:[^-]|-(?!->))*-->)*(?=<\/\k<tag>)|\s*(?:${stamp}\s*)?${cdata}(?:\]\]>)?|[ \t]*\n.*|(?! (?:element|tag)\b).*`;
const flag = String.raw`(?<![\w-])--?[\w-]{0,40}`;
const user = String.raw`(?<![^\s"'(])(?:(?-i:-u)[ \t]*|-[a-z]{1,8}(?-i:u)[ \t]+|--(?:proxy-)?user(?:[ \t]+|=))`;
const rule = (label: string, value: string) => new RegExp(`(${label})(?:${value})`, "gimu");

const rules = [
  rule(
    String.raw`^(?:${stamp}\s)?${gap}(?:\[\w+\]${gap})?(?:export |set )?["']?[\w.-]*${password}${assigned}`,
    `(?!${complaint}).+`,
  ),
  rule(`${password}${assigned}`, passwordValue),
  rule(`${secret}${assigned}`, secretValue),
  rule(`${flag}(?:${password}|${secret})[ \\t]+`, word),
  rule(String.raw`${user}(?<quote>["'])[^\s:"']*:`, String.raw`(?:\\.|(?!\k<quote>)[^\\\n])*`),
  rule(String.raw`${user}(?!\d+:\d+(?:\s|$))[^\s:"']*:`, word),
  rule(String.raw`<(?<tag>[\w.:-]*(?:${password}|${secret}))(?:\s[^<>]*)?(?<!\/)>`, element),
  rule(
    String.raw`<name>\s*(?:[\w-]*token|[\w-]*key|authorization)\s*<\/name>[^<]*<(?<tag>value)>`,
    element,
  ),
  rule(
    "bearer[ \\t]+",
    String.raw`(?!(?:token|authentication|authorization)(?:[,.;:]?\s|$))${word}`,
  ),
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
