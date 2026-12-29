// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { DatabaseSync } from "node:sqlite";
import { RolloutBindingSchema } from "@spi-code/contracts";
import type { RolloutHeld, RolloutSend } from "@spi-code/core";
import { z } from "zod";

const autoSchema = z.strictObject({ target: z.string(), since: z.iso.datetime() });
const sendSchema = z.strictObject({
  repo: z.string(),
  target: z.string(),
  verb: z.enum(["send", "merge", "rerun"]),
  at: z.iso.datetime(),
  ...RolloutBindingSchema.shape,
  refused: z.string().optional(),
});

/** All the rollout keeps: the Auto switch, and one line per fork for a send GitHub has not shown. */
export class RolloutStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(
      `CREATE TABLE IF NOT EXISTS rollout_sends (repo TEXT PRIMARY KEY, line TEXT NOT NULL) STRICT;
       CREATE TABLE IF NOT EXISTS rollout_auto (id INTEGER PRIMARY KEY CHECK (id = 1), line TEXT NOT NULL) STRICT`,
    );
  }

  auto(): RolloutHeld["auto"] {
    const row = this.db.prepare("SELECT line FROM rollout_auto").get();
    return row && autoSchema.parse(JSON.parse(String(row.line)));
  }

  setAuto(auto: RolloutHeld["auto"]): void {
    if (auto)
      this.db
        .prepare("INSERT OR REPLACE INTO rollout_auto (id, line) VALUES (1, ?)")
        .run(JSON.stringify(auto));
    else this.db.exec("DELETE FROM rollout_auto");
  }

  /** Throws on a line this build cannot read, because a send that is not counted could go twice. */
  sends(): RolloutSend[] {
    return this.db
      .prepare("SELECT line FROM rollout_sends ORDER BY repo")
      .all()
      .map(({ line }) => sendSchema.parse(JSON.parse(String(line))) as RolloutSend);
  }

  put(line: RolloutSend): void {
    this.db
      .prepare("INSERT OR REPLACE INTO rollout_sends (repo, line) VALUES (?, ?)")
      .run(line.repo, JSON.stringify(line));
  }

  refuse(line: RolloutSend, refused: string): void {
    if (this.sends().some(({ repo, at }) => repo === line.repo && at === line.at))
      this.put({ ...line, refused });
  }

  keep(lines: readonly RolloutSend[]): void {
    for (const { repo, at } of this.sends())
      if (!lines.some((line) => line.repo === repo && line.at === at))
        this.db.prepare("DELETE FROM rollout_sends WHERE repo = ?").run(repo);
  }
}
