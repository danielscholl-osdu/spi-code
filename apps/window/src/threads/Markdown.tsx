// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ReactNode } from "react";
import { CopyButton, RequestPill } from "./parts.js";
import { REQUEST_MENTION } from "./request-links.js";

type Align = "left" | "center" | "right" | undefined;

type Block =
  | { kind: "p"; text: string }
  | { kind: "h"; level: number; text: string }
  | { kind: "code"; text: string }
  | { kind: "list"; ordered: boolean; start: number; items: string[] }
  | { kind: "table"; align: Align[]; head: string[]; rows: string[][] };

const FENCE = /^\s*```/;
const HEADING = /^(#{1,6})\s+(.*)$/;
const LIST_ITEM = /^(\s*)(?:[-*+]|(\d+)[.)])\s+(.*)$/;
const DELIMITER_CELL = /^\s*(:?)-+(:?)\s*$/;
const startsBlock = (line: string) =>
  FENCE.test(line) || HEADING.test(line) || LIST_ITEM.test(line);

/** A table row's cells, and whether it has a pipe that splits them. Escaped pipes and pipes inside a closed code span stay in their cell. */
function split(line: string): { row: string[]; piped: boolean } {
  const text = line.trim();
  const out: string[] = [];
  let cell = "";
  let piped = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\" && text[i + 1] === "|") {
      cell += "|";
      i += 2;
      continue;
    }
    if (ch === "`") {
      let run = 1;
      while (text[i + run] === "`") run++;
      const fence = "`".repeat(run);
      let close = text.indexOf(fence, i + run);
      while (close !== -1 && text[close + run] === "`") {
        let past = close;
        while (text[past] === "`") past++;
        close = text.indexOf(fence, past);
      }
      if (close === -1) {
        cell += fence;
        i += run;
        continue;
      }
      cell += text.slice(i, close + run).replaceAll("\\|", "|");
      i = close + run;
      continue;
    }
    if (ch === "|") {
      piped = true;
      if (i > 0) out.push(cell);
      cell = "";
      i++;
      continue;
    }
    cell += ch;
    i++;
  }
  if (cell.trim() || !text.endsWith("|")) out.push(cell);
  return { row: out.map((c) => c.trim()), piped };
}

function cells(line: string): string[] | undefined {
  const { row, piped } = split(line);
  return piped ? row : undefined;
}

function alignments(line: string, width: number): Align[] | undefined {
  const { row } = split(line);
  if (row.length !== width) return undefined;
  const out: Align[] = [];
  for (const cell of row) {
    const m = DELIMITER_CELL.exec(cell);
    if (!m) return undefined;
    out.push(m[1] && m[2] ? "center" : m[2] ? "right" : m[1] ? "left" : undefined);
  }
  return out;
}

function tableAt(lines: string[], i: number) {
  const head = cells(lines[i] ?? "");
  const align = head?.length && alignments(lines[i + 1] ?? "", head.length);
  return head && align ? { head, align } : undefined;
}

function blocks(source: string): Block[] {
  const out: Block[] = [];
  const lines = source.split(/\r\n?|[\n\u2028\u2029]/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (FENCE.test(line)) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !FENCE.test(lines[i] ?? "")) code.push(lines[i++] ?? "");
      i++;
      out.push({ kind: "code", text: code.join("\n") });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      out.push({ kind: "h", level: heading[1]?.length ?? 1, text: heading[2] ?? "" });
      i++;
      continue;
    }
    const item = LIST_ITEM.exec(line);
    if (item) {
      const ordered = Boolean(item[2]);
      const items: string[] = [];
      for (
        let m: RegExpExecArray | null = item;
        m && Boolean(m[2]) === ordered && (!ordered || m[1] === item[1]);
        m = LIST_ITEM.exec(lines[i] ?? "")
      ) {
        items.push(m[3] ?? "");
        i++;
      }
      out.push({ kind: "list", ordered, start: Number(item[2] ?? 1), items });
      continue;
    }
    const table = tableAt(lines, i);
    if (table) {
      const width = table.head.length;
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && (lines[i] ?? "").trim() && !startsBlock(lines[i] ?? "")) {
        const row = split(lines[i] ?? "").row.slice(0, width);
        rows.push([...row, ...Array<string>(width - row.length).fill("")]);
        i++;
      }
      out.push({ kind: "table", ...table, rows });
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const para = [line];
    i++;
    while (
      i < lines.length &&
      (lines[i] ?? "").trim() &&
      !startsBlock(lines[i] ?? "") &&
      !tableAt(lines, i)
    ) {
      para.push(lines[i] ?? "");
      i++;
    }
    out.push({ kind: "p", text: para.join("\n") });
  }
  return out;
}

const INLINE = /`([^`]+)`|\*\*([^*]+)\*\*|\*([^*\s][^*]*)\*|\[([^\]]+)\]\(([^)\s]+)\)/g;

/** The request a number in the text means, or nothing when it can't be told. */
export type ResolveRequest = (mark: string, number: string, before: string) => string | undefined;

interface Context {
  onOpenLink?: ((url: string) => void) | undefined;
  resolve?: ResolveRequest | undefined;
}

function mentions(text: string, before: string, { resolve, onOpenLink }: Context): ReactNode[] {
  if (!resolve) return [text];
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(REQUEST_MENTION)) {
    const at = m.index ?? 0;
    const mark = m[2] ?? "#";
    const number = m[3] ?? "";
    const url = resolve(mark, number, before + text.slice(0, at));
    if (!url) continue;
    if (at > last) out.push(text.slice(last, at));
    out.push(
      <RequestPill
        key={`request${at}`}
        words={`${mark === "!" ? "MR" : "PR"} ${mark}${number}`}
        url={url}
        onOpenLink={onOpenLink}
      />,
    );
    last = at + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const REQUEST_PATH = /^https:\/\/.+\/(?:pull|merge_requests)\/(\d+)\/?$/u;
/** A request, or a run or job on either forge. */
const FORGE_PATH =
  /^https:\/\/.+\/(?:pull|merge_requests|actions\/runs|pipelines|jobs)\/\d+(?:\/job\/\d+)?\/?$/u;

function inline(text: string, context: Context): ReactNode[] {
  const { onOpenLink } = context;
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    const at = m.index ?? 0;
    if (at > last) out.push(...mentions(text.slice(last, at), text.slice(0, last), context));
    const key = `${at}`;
    const before = text.slice(0, at);
    if (m[1] !== undefined) out.push(<code key={key}>{m[1]}</code>);
    else if (m[2] !== undefined)
      out.push(<strong key={key}>{mentions(m[2], before, context)}</strong>);
    else if (m[3] !== undefined) out.push(<em key={key}>{mentions(m[3], before, context)}</em>);
    else {
      const url = m[5] ?? "";
      const words = m[4] ?? "";
      out.push(
        !/^https?:\/\//.test(url) ? (
          words
        ) : FORGE_PATH.test(url) && words.length < 24 ? (
          <RequestPill
            key={key}
            words={words}
            url={url}
            plain={!REQUEST_PATH.test(url)}
            onOpenLink={onOpenLink}
          />
        ) : (
          <a
            key={key}
            href={url}
            onClick={(event) => {
              event.preventDefault();
              onOpenLink?.(url);
            }}
          >
            {words}
          </a>
        ),
      );
    }
    last = at + m[0].length;
  }
  if (last < text.length) out.push(...mentions(text.slice(last), text.slice(0, last), context));
  return out;
}

/** The markdown Copilot writes: paragraphs, headings, lists, tables, code and inline marks. No HTML passes through. */
export function Markdown({ text, ...context }: { text: string } & Context) {
  return (
    <div className="thread-md">
      {blocks(text).map((block, index) => {
        const key = `${block.kind}${index}`;
        if (block.kind === "code")
          return (
            <div key={key} className="thread-md-code">
              <pre>
                <code>{block.text}</code>
              </pre>
              <CopyButton text={block.text} label="Copy code" />
            </div>
          );
        if (block.kind === "h")
          return (
            <p key={key} className="thread-md-h" data-level={Math.min(block.level, 3)}>
              {inline(block.text, context)}
            </p>
          );
        if (block.kind === "table")
          return (
            <div key={key} className="thread-md-table">
              <table>
                <thead>
                  <tr>
                    {block.head.map((cell, n) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: cells have no identity beyond their place
                      <th key={n} data-align={block.align[n]}>
                        {inline(cell, context)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, r) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity beyond their place
                    <tr key={r}>
                      {row.map((cell, n) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: cells have no identity beyond their place
                        <td key={n} data-align={block.align[n]}>
                          {inline(cell, context)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        if (block.kind === "list") {
          const List = block.ordered ? "ol" : "ul";
          return (
            <List key={key} {...(block.ordered ? { start: block.start } : {})}>
              {block.items.map((item, n) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: items have no identity beyond their place
                <li key={n}>{inline(item, context)}</li>
              ))}
            </List>
          );
        }
        return <p key={key}>{inline(block.text, context)}</p>;
      })}
    </div>
  );
}
