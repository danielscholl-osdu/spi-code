// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { PROTOCOL_VERSION, type RequestChecks } from "@spi-code/contracts";
import type { HostRoutes } from "../process/port.js";
import type { SpiJobs } from "./spi-jobs.js";

export function requestCheckRoutes(read: (threadId: string) => Promise<RequestChecks>): HostRoutes {
  return {
    "thread.request.checks": async (request, send) => {
      if (request.type !== "thread.request.checks") return;
      send({
        version: PROTOCOL_VERSION,
        id: request.id,
        kind: "response",
        type: "thread.request.checks.result",
        payload: await read(request.payload.threadId),
      });
    },
  };
}

export function jobRoutes(jobs: () => SpiJobs): HostRoutes {
  return {
    "thread.jobs": async (request, send) => {
      if (request.type !== "thread.jobs") return;
      const { threadId } = request.payload;
      send({
        version: PROTOCOL_VERSION,
        id: request.id,
        kind: "response",
        type: "thread.jobs.result",
        payload: { threadId, jobs: await jobs().list(threadId) },
      });
    },
    "thread.job.stop": async (request, send) => {
      if (request.type !== "thread.job.stop") return;
      const { threadId, jobId } = request.payload;
      const stopped = await jobs().stop(threadId, jobId);
      send({
        version: PROTOCOL_VERSION,
        id: request.id,
        kind: "response",
        type: "thread.job.stopped",
        payload: { threadId, jobId, stopped },
      });
    },
    "thread.job.log": async (request, send) => {
      if (request.type !== "thread.job.log") return;
      const { threadId, jobId, stream, offset = 0 } = request.payload;
      const page = await jobs().log(threadId, jobId, stream, offset);
      send({
        version: PROTOCOL_VERSION,
        id: request.id,
        kind: "response",
        type: "thread.job.log.result",
        payload: { threadId, jobId, stream, ...page },
      });
    },
  };
}
