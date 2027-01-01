// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { stripVTControlCharacters } from "node:util";
import {
  type JobEnded,
  type JobResult,
  JobResultSchema,
  type JobStream,
} from "@spi-code/contracts";

const TAIL_LIMIT = 16 * 1024;
const LOG_PAGE = 64 * 1024;
const LINE_LIMIT = 200;

/** What the journal and the ledger hold in place of a command's output. */
export const NOT_KEPT: JobResult = {
  kind: "text",
  stdout: "Output not kept",
  stderr: "",
  truncated: false,
};

/** A job without what its command printed. A check wait's result is the host's own read. */
export function unprinted({ lastLine: _, ...job }: JobEnded): JobEnded {
  return job.kind === "wait" || !job.result ? job : { ...job, result: NOT_KEPT };
}

const continues = (byte = 0) => (byte & 0xc0) === 0x80;

/** Makes room for more bytes, or throws when there is none. */
type Reserve = (bytes: number) => void;

/** One stream's text, grown in place so a page is read without joining the rest. */
class Stream {
  private bytes = Buffer.alloc(0);
  private size = 0;

  constructor(private readonly reserve: Reserve) {}

  get held() {
    return this.bytes.length;
  }

  add(text: string) {
    const more = Buffer.from(text);
    const size = this.size + more.length;
    if (size > this.held) this.resize(Math.max(size, this.held * 2));
    more.copy(this.bytes, this.size);
    this.size = size;
  }

  private resize(length: number) {
    if (length > this.held) this.reserve(length - this.held);
    const bytes = Buffer.alloc(length);
    this.bytes.copy(bytes, 0, 0, this.size);
    this.bytes = bytes;
  }

  /** Gives back the room it grew and did not use. */
  fit() {
    this.resize(this.size);
  }

  tail() {
    let start = Math.max(0, this.size - TAIL_LIMIT);
    const truncated = start > 0;
    while (truncated && continues(this.bytes[start])) start++;
    return { text: this.bytes.toString("utf8", start, this.size), truncated };
  }

  page(offset: number) {
    const start = Math.min(offset, this.size);
    let end = Math.min(start + LOG_PAGE, this.size);
    while (end < this.size && continues(this.bytes[end])) end++;
    return {
      text: this.bytes.toString("utf8", start, end),
      nextOffset: end,
      eof: end === this.size,
    };
  }
}

function lastLineOf({ text }: { text: string }): string | undefined {
  return stripVTControlCharacters(text)
    .split(/[\r\n]+/u)
    .filter((line) => line.trim())
    .at(-1)
    ?.trim()
    .slice(0, LINE_LIMIT)
    .replace(/[\uD800-\uDBFF]$/, "");
}

/** What a command printed, redacted. */
export class JobOutput {
  private readonly stdout: Stream;
  private readonly stderr: Stream;
  private json = Buffer.alloc(0);

  constructor(private readonly reserve: Reserve = () => {}) {
    this.stdout = new Stream(reserve);
    this.stderr = new Stream(reserve);
  }

  get held() {
    return this.stdout.held + this.stderr.held + this.json.length;
  }

  write(stream: JobStream, text: string) {
    this[stream].add(text);
  }

  page(stream: JobStream, offset: number) {
    return this[stream].page(offset);
  }

  lastLine(failed = false) {
    return (failed && lastLineOf(this.stderr.tail())) || lastLineOf(this.stdout.tail());
  }

  /** Nothing more is printed. `result` is its JSON, when it printed JSON. */
  end(result?: JobResult) {
    this.stdout.fit();
    this.stderr.fit();
    if (result?.kind !== "json") return;
    const json = Buffer.from(JSON.stringify(result));
    try {
      this.reserve(json.length);
      this.json = json;
    } catch {
      // The text says the same.
    }
  }

  result(): JobResult {
    if (this.json.length) return JobResultSchema.parse(JSON.parse(this.json.toString()));
    const stdout = this.stdout.tail();
    const stderr = this.stderr.tail();
    return {
      kind: "text",
      stdout: stdout.text,
      stderr: stderr.text,
      truncated: stdout.truncated || stderr.truncated,
    };
  }
}

/** Every command's output, in memory only until SPI Code quits, and never over `limit` bytes. */
export class JobOutputs {
  private readonly outputs = new Map<string, JobOutput>();
  /** The commands that ended, the earliest first. */
  private readonly ended = new Set<string>();

  constructor(private readonly limit: number) {}

  get held() {
    let held = 0;
    for (const output of this.outputs.values()) held += output.held;
    return held;
  }

  open(jobId: string): JobOutput {
    const output = new JobOutput((bytes) => this.reserve(bytes));
    this.outputs.set(jobId, output);
    return output;
  }

  get(jobId: string): JobOutput | undefined {
    return this.outputs.get(jobId);
  }

  end(jobId: string, result?: JobResult) {
    this.outputs.get(jobId)?.end(result);
    this.ended.add(jobId);
  }

  discard(jobId: string) {
    this.outputs.delete(jobId);
    this.ended.delete(jobId);
  }

  private reserve(bytes: number) {
    let over = this.held + bytes - this.limit;
    for (const jobId of this.ended) {
      if (over <= 0) return;
      const freed = this.outputs.get(jobId)?.held ?? 0;
      if (!freed) continue;
      this.discard(jobId);
      over -= freed;
    }
    if (over > 0)
      throw new Error("The command was ended because SPI Code has no room for more output.");
  }
}
