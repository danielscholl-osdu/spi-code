// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { FailureClass } from "../../src/model/attribution";
import type { QueueItem } from "../../src/model/queue";

/** What makes a queue item each class of failure. */
export const overrides: Record<FailureClass, Partial<QueueItem>> = {
  ENV: { kind: "lanes" },
  ACCESS: {
    kind: "access",
    cause: [
      { label: "reason", value: 'denied: "ghcr.io/azure/osdu-spi-legal:pr-9" requires auth' },
    ],
  },
  TEST: { kind: "template-red", cause: [{ label: "reason", value: "failed suites: acceptance" }] },
  HALT: {
    kind: "halt",
    rung: 0,
    halt: { fork: "entitlements", code: "UNKNOWN_TOP_LEVEL", entries: ["schemathesis-tests"] },
  },
  TOOLCHAIN: {
    cause: [
      {
        label: "reason",
        value: "RequireJavaVersion: JDK 17.0.20-1 is outside the allowed range [25,)",
      },
    ],
  },
  CONFLICT: { kind: "conflict", rung: 0 },
  POLICY: {},
  INFRA: {},
  BUILD: { kind: "release-red", cause: [{ label: "check", value: "Java Build › Run Java Build" }] },
  UNREAD: {},
};
