// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type JobStream,
  type JobSummary,
  type Message,
  PROTOCOL_VERSION,
  parseMessage,
} from "@spi-code/contracts";
import { createStore } from "zustand/vanilla";
import { hostMessages } from "../app/host-messages.js";

type Request = Extract<Message, { kind: "request" }>;

export const POLL_MS = 2000;

export interface JobLog {
  text: string;
  nextOffset: number;
  eof: boolean;
  /** The end was read after the job ended; an end read while it ran may grow. */
  final?: true;
  reading: boolean;
  /** Why the last page was not read. */
  reason?: string;
  /** The host had no such log file at the last reply; kept while the next read is out. */
  gone?: true;
}

type JobsState = {
  /** Each thread's jobs as the host last listed them; absent until read, or once the host went away. */
  lists: Readonly<Record<string, readonly JobSummary[]>>;
  /** Each thread's last list, kept while the host is away to name the work whose state is not known. */
  known: Readonly<Record<string, readonly JobSummary[]>>;
  /** Jobs the operator stopped that the host has not yet listed as ended. */
  stopping: Readonly<Record<string, true>>;
  logs: Readonly<Record<string, JobLog>>;
  read(threadId: string): void;
  /**
   * While a thread is followed or a Stop on it is pending, its list is read when following
   * starts and every two seconds after, whatever the last read returned.
   */
  follow(threadId: string, live: boolean): void;
  /** The thread's page closed: no more timed reads, even for a pending Stop. */
  leave(threadId: string): void;
  stop(threadId: string, jobId: string): void;
  /** `ended`: the host listed the job as ended before this read, so its end is the log's end. */
  readLog(threadId: string, jobId: string, stream: JobStream, ended?: boolean): void;
  receive(reply: Message): void;
};

export const jobKey = (threadId: string, jobId: string) => `${threadId}\0${jobId}`;
export const logKey = (threadId: string, jobId: string, stream: JobStream) =>
  `${jobKey(threadId, jobId)}\0${stream}`;

export function createJobsStore(
  post: (message: Message) => void = postToHost,
  timers: Pick<typeof globalThis, "setTimeout" | "clearTimeout"> = globalThis,
) {
  const waiting = new Map<string, (reply: Message) => void>();
  const reading = new Set<string>();
  /** Threads to read once the read in flight returns, because what it reads may be older. */
  const again = new Set<string>();
  const polls = new Map<string, ReturnType<typeof setTimeout>>();
  const followed = new Set<string>();
  /** Stops the host answered; the reply re-reads, so the next list to land was sent after it. */
  const answered = new Set<string>();
  const request = (
    type: Request["type"],
    payload: Request["payload"],
    then: (reply: Message) => void,
  ) => {
    const id = crypto.randomUUID();
    const parsed = parseMessage({ version: PROTOCOL_VERSION, id, kind: "request", type, payload });
    if (!parsed.ok) throw new Error(`Window generated an invalid ${type}`);
    waiting.set(id, then);
    try {
      post(parsed.message);
    } catch {
      waiting.delete(id);
      then(unavailable(id));
    }
  };
  return createStore<JobsState>()((set, get) => {
    const stopped = (threadId: string) =>
      Object.keys(get().stopping).some((key) => key.startsWith(`${threadId}\0`));
    const read = (threadId: string) => {
      if (reading.has(threadId)) {
        again.add(threadId);
        return;
      }
      reading.add(threadId);
      request("thread.jobs", { threadId }, (reply) => {
        reading.delete(threadId);
        if (again.delete(threadId)) return read(threadId);
        if (reply.type !== "thread.jobs.result") return;
        const { jobs } = reply.payload;
        const stands = (key: string) => {
          if (!key.startsWith(`${threadId}\0`)) return true;
          if (answered.delete(key)) return false;
          const job = jobs.find(({ jobId }) => jobKey(threadId, jobId) === key);
          return job !== undefined && job.state !== "ended";
        };
        const printed = new Set(
          get().known[threadId]?.flatMap(({ jobId, lastLine }) => (lastLine ? jobId : [])),
        );
        // The host lists an ended job's last line for as long as it holds its log.
        const dropped = jobs.filter(
          ({ jobId, state, lastLine }) => state === "ended" && !lastLine && printed.has(jobId),
        );
        for (const { jobId } of dropped) forget(threadId, jobId, "stdout", "stderr");
        set(({ lists, known, stopping }) => ({
          lists: { ...lists, [threadId]: jobs },
          known: { ...known, [threadId]: jobs },
          stopping: Object.fromEntries(
            Object.keys(stopping)
              .filter(stands)
              .map((key) => [key, true as const]),
          ),
        }));
      });
    };
    /** What was read of a log is no longer the log. */
    const forget = (threadId: string, jobId: string, ...streams: JobStream[]) => {
      const keys = new Set(streams.map((stream) => logKey(threadId, jobId, stream)));
      set(({ logs }) => ({
        logs: Object.fromEntries(Object.entries(logs).filter(([key]) => !keys.has(key))),
      }));
    };
    const arm = (threadId: string) =>
      polls.set(
        threadId,
        timers.setTimeout(() => tick(threadId), POLL_MS),
      );
    const tick = (threadId: string) => {
      polls.delete(threadId);
      if (!followed.has(threadId) && !stopped(threadId)) return;
      if (!reading.has(threadId)) read(threadId);
      arm(threadId);
    };
    const clear = (threadId: string) => {
      const poll = polls.get(threadId);
      if (poll !== undefined) timers.clearTimeout(poll);
      polls.delete(threadId);
    };
    /** A turn was given these endings, so the list kept stops saying they are held until a read lands. */
    const give = (threadId: string, given: ReadonlySet<string>) => {
      if (!given.size) return;
      const mark = (all: JobsState["lists"]) => {
        const jobs = all[threadId]?.map((job) =>
          job.state === "ended" && job.delivery === "held" && given.has(job.jobId)
            ? { ...job, delivery: "given" as const }
            : job,
        );
        return jobs ? { ...all, [threadId]: jobs } : all;
      };
      set(({ lists, known }) => ({ lists: mark(lists), known: mark(known) }));
      read(threadId);
    };
    const lose = (restarted: boolean) => {
      const known = Object.keys(get().known);
      waiting.clear();
      reading.clear();
      again.clear();
      answered.clear();
      set({ lists: {}, stopping: {}, logs: {} });
      if (restarted) for (const threadId of known) read(threadId);
    };
    return {
      lists: {},
      known: {},
      stopping: {},
      logs: {},
      read,
      follow(threadId, live) {
        if (!live) {
          followed.delete(threadId);
          if (!stopped(threadId)) clear(threadId);
          return;
        }
        followed.add(threadId);
        if (!polls.has(threadId)) tick(threadId);
      },
      leave(threadId) {
        followed.delete(threadId);
        clear(threadId);
      },
      stop(threadId, jobId) {
        const key = jobKey(threadId, jobId);
        if (get().stopping[key]) return;
        set(({ stopping }) => ({ stopping: { ...stopping, [key]: true } }));
        if (!polls.has(threadId)) arm(threadId);
        request("thread.job.stop", { threadId, jobId }, () => {
          answered.add(key);
          read(threadId);
        });
      },
      readLog(threadId, jobId, stream, ended = false) {
        const key = logKey(threadId, jobId, stream);
        const known = get().logs[key];
        if (known?.reading) return;
        const offset = known?.nextOffset ?? 0;
        const page = { text: "", nextOffset: 0, eof: false, ...known, reading: true };
        delete page.reason;
        delete page.final;
        set(({ logs }) => ({ logs: { ...logs, [key]: page } }));
        request("thread.job.log", { threadId, jobId, stream, offset }, (reply) => {
          const current = get().logs[key];
          if (current !== page) return;
          const read = reply.type === "thread.job.log.result" ? reply.payload : undefined;
          const gone = read?.available === false;
          if (read && !gone && read.nextOffset < offset) {
            forget(threadId, jobId, stream);
            return get().readLog(threadId, jobId, stream, ended);
          }
          const next: JobLog = read
            ? {
                text: gone ? "" : current.text + read.text,
                nextOffset: gone ? 0 : read.nextOffset,
                eof: read.eof,
                ...(gone ? { gone: true as const } : {}),
                ...(ended && (read.eof || gone) ? { final: true as const } : {}),
                reading: false,
              }
            : {
                ...current,
                reading: false,
                reason:
                  reply.type === "error" ? reply.payload.message : "The host did not read the log.",
              };
          set(({ logs }) => ({ logs: { ...logs, [key]: next } }));
        });
      },
      receive(reply) {
        if (reply.type === "host.hello") return lose(true);
        if (reply.type === "error" && reply.payload.code === "host_unavailable") return lose(false);
        if (reply.type === "thread.events") {
          const { threadId, events } = reply.payload;
          const given = events.flatMap((event) => (event.type === "job.given" ? event.jobId : []));
          return give(threadId, new Set(given));
        }
        if (reply.kind !== "response") return;
        const then = waiting.get(reply.id);
        if (!then) return;
        waiting.delete(reply.id);
        then(reply);
      },
    };
  });
}

const unavailable = (id: string): Message => ({
  version: PROTOCOL_VERSION,
  id,
  kind: "response",
  type: "error",
  payload: { code: "host_unavailable", message: "The host is not connected." },
});

function postToHost(message: Message) {
  window.spi?.postMessage(message);
}

export const jobsStore = createJobsStore();
hostMessages.subscribe((message) => jobsStore.getState().receive(message));
