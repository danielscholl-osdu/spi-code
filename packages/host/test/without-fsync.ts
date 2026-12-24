// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { DatabaseSync } from "node:sqlite";
import { expect } from "vitest";

// A setup file: a store the tests open skips fsync, which only a power cut needs and which takes
// most of a store test's time on Windows. The store's own tests keep it, and so does a process a
// test starts.
if (!/[\\/]src[\\/]store[\\/]/.test(expect.getState().testPath ?? "")) {
  const { exec } = DatabaseSync.prototype;
  DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string) {
    exec.call(this, sql === "PRAGMA synchronous = FULL" ? "PRAGMA synchronous = OFF" : sql);
  };
}
