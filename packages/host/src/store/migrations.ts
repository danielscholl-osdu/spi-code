// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { DatabaseSync } from "node:sqlite";

const migrations: Array<string | { sql: string; shrink: boolean }> = [
  `
    CREATE TABLE runs (
      id TEXT PRIMARY KEY NOT NULL,
      kind TEXT NOT NULL,
      title TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE run_events (
      run_id TEXT NOT NULL REFERENCES runs(id),
      seq INTEGER NOT NULL CHECK (seq > 0 AND seq <= 9007199254740991),
      kind TEXT NOT NULL,
      message TEXT,
      data_json TEXT CHECK (data_json IS NULL OR json_valid(data_json)),
      created_at TEXT NOT NULL,
      PRIMARY KEY (run_id, seq)
    ) STRICT;
    CREATE TRIGGER run_events_no_update BEFORE UPDATE ON run_events
    BEGIN SELECT RAISE(ABORT, 'run_events are append-only'); END;
    CREATE TRIGGER run_events_no_delete BEFORE DELETE ON run_events
    BEGIN SELECT RAISE(ABORT, 'run_events are append-only'); END;
  `,
  `
    CREATE TABLE threads (
      id TEXT PRIMARY KEY NOT NULL,
      fleet TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE messages (
      id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL REFERENCES threads(id),
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE intents (
      id TEXT PRIMARY KEY NOT NULL,
      run_id TEXT NOT NULL REFERENCES runs(id),
      kind TEXT NOT NULL,
      state TEXT NOT NULL,
      data_json TEXT NOT NULL CHECK (json_valid(data_json)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE approvals (
      id TEXT PRIMARY KEY NOT NULL,
      intent_id TEXT NOT NULL REFERENCES intents(id),
      state TEXT NOT NULL,
      data_json TEXT NOT NULL CHECK (json_valid(data_json)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE waits (
      id TEXT PRIMARY KEY NOT NULL,
      run_id TEXT NOT NULL REFERENCES runs(id),
      kind TEXT NOT NULL,
      state TEXT NOT NULL,
      data_json TEXT NOT NULL CHECK (json_valid(data_json)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE worktrees (
      id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL REFERENCES threads(id),
      repo TEXT NOT NULL,
      path TEXT NOT NULL,
      branch TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE leases (
      fleet TEXT PRIMARY KEY NOT NULL,
      owner TEXT,
      fence INTEGER NOT NULL CHECK (fence >= 0 AND fence <= 9007199254740991),
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE facts_snapshots (
      cursor INTEGER PRIMARY KEY AUTOINCREMENT,
      fleet TEXT NOT NULL,
      at INTEGER NOT NULL,
      facts TEXT NOT NULL CHECK (json_valid(facts)),
      envelope TEXT NOT NULL CHECK (json_valid(envelope)),
      fence INTEGER NOT NULL CHECK (fence > 0 AND fence <= 9007199254740991)
    ) STRICT;
    CREATE INDEX facts_snapshots_fleet_cursor ON facts_snapshots (fleet, cursor);
    CREATE INDEX facts_snapshots_at ON facts_snapshots (at);
  `,
  `
    CREATE TABLE seen_baselines (
      fleet TEXT PRIMARY KEY NOT NULL,
      cursor INTEGER NOT NULL CHECK (cursor > 0 AND cursor <= 9007199254740991),
      items TEXT NOT NULL CHECK (json_valid(items)),
      at INTEGER NOT NULL
    ) STRICT;
  `,
  `
    ALTER TABLE seen_baselines ADD COLUMN observed_at INTEGER;
  `,
  `
    CREATE TABLE thread_workspaces (
      thread_id TEXT PRIMARY KEY NOT NULL,
      repository TEXT NOT NULL,
      clone_path TEXT NOT NULL,
      path TEXT NOT NULL,
      worktree_id TEXT NOT NULL,
      branch TEXT NOT NULL,
      base_ref TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      target TEXT NOT NULL,
      source_repository TEXT,
      source_branch TEXT,
      created_at INTEGER NOT NULL,
      deleted_at INTEGER,
      reason TEXT
    ) STRICT;
    CREATE UNIQUE INDEX thread_workspaces_branch
      ON thread_workspaces(repository, branch) WHERE deleted_at IS NULL;
  `,
  {
    sql: `
      DELETE FROM facts_snapshots
        WHERE cursor NOT IN (SELECT MAX(cursor) FROM facts_snapshots GROUP BY fleet);
      DROP INDEX facts_snapshots_fleet_cursor;
      DROP INDEX facts_snapshots_at;
      CREATE UNIQUE INDEX facts_snapshots_fleet ON facts_snapshots (fleet);
      CREATE TABLE snapshots_shown (
        fleet TEXT NOT NULL,
        cursor INTEGER NOT NULL CHECK (cursor > 0 AND cursor <= 9007199254740991),
        items TEXT NOT NULL CHECK (json_valid(items)),
        observed_at INTEGER,
        at INTEGER NOT NULL,
        PRIMARY KEY (fleet, cursor)
      ) STRICT;
    `,
    shrink: true,
  },
  `
    ALTER TABLE seen_baselines ADD COLUMN pulls_at INTEGER;
    ALTER TABLE seen_baselines ADD COLUMN earlier_at INTEGER;
    ALTER TABLE snapshots_shown ADD COLUMN pulls_at INTEGER;
  `,
  `
    CREATE TABLE known_services (
      fleet TEXT NOT NULL,
      id TEXT NOT NULL,
      definition TEXT NOT NULL CHECK (json_valid(definition)),
      PRIMARY KEY (fleet, id)
    ) STRICT;
  `,
  `
    CREATE TABLE act_cards (
      raised_order INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      thread_id TEXT NOT NULL,
      fork TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN (
        'pending', 'approved', 'binding failed', 'executing', 'applied',
        'not applied', 'unknown', 'declined', 'invalidated'
      )),
      card_json TEXT NOT NULL CHECK (json_valid(card_json))
    ) STRICT;
    CREATE INDEX act_cards_fork ON act_cards (fork, raised_order DESC);
    CREATE INDEX act_cards_thread ON act_cards (thread_id);
    CREATE TABLE act_intents (
      card_id TEXT PRIMARY KEY NOT NULL REFERENCES act_cards(id),
      intent_json TEXT NOT NULL CHECK (json_valid(intent_json)),
      closed_as TEXT CHECK (closed_as IN ('applied', 'not applied')),
      charged INTEGER NOT NULL DEFAULT 1 CHECK (charged IN (0, 1))
    ) STRICT;
  `,
  `
    ALTER TABLE act_intents RENAME TO old_act_intents;
    ALTER TABLE act_cards RENAME TO old_act_cards;
    CREATE TABLE act_cards (
      raised_order INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      thread_id TEXT NOT NULL,
      fork TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN (
        'pending', 'approved', 'waiting', 'binding failed', 'executing', 'applied',
        'not applied', 'unknown', 'declined', 'invalidated'
      )),
      card_json TEXT NOT NULL CHECK (json_valid(card_json)),
      approval_order INTEGER UNIQUE
    ) STRICT;
    INSERT INTO act_cards (raised_order, id, thread_id, fork, state, card_json)
      SELECT raised_order, id, thread_id, fork, state, card_json FROM old_act_cards;
    CREATE TABLE act_intents (
      card_id TEXT PRIMARY KEY NOT NULL REFERENCES act_cards(id),
      intent_json TEXT NOT NULL CHECK (json_valid(intent_json)),
      closed_as TEXT CHECK (closed_as IN ('applied', 'not applied')),
      charged INTEGER NOT NULL DEFAULT 1 CHECK (charged IN (0, 1))
    ) STRICT;
    INSERT INTO act_intents SELECT card_id, intent_json, closed_as, charged FROM old_act_intents;
    DROP TABLE old_act_intents;
    DROP TABLE old_act_cards;
    CREATE INDEX act_cards_fork ON act_cards (fork, raised_order DESC);
    CREATE INDEX act_cards_thread ON act_cards (thread_id);
  `,
  `
    CREATE TABLE phases (
      id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN (
        'not-approved', 'active', 'paused', 'finished', 'ended', 'superseded', 'done', 'void'
      )),
      card_json TEXT NOT NULL CHECK (json_valid(card_json)),
      approved_by TEXT,
      approved_at INTEGER,
      newer TEXT CHECK (newer = 'finish-first'),
      superseded_by TEXT,
      held_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(held_json)),
      stops_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(stops_json)),
      last_seen_at INTEGER NOT NULL,
      closing_receipt INTEGER NOT NULL DEFAULT 0 CHECK (closing_receipt IN (0, 1)),
      CHECK ((approved_at IS NULL) = (approved_by IS NULL))
    ) STRICT;
    CREATE UNIQUE INDEX phase_rollout_live ON phases(commit_sha)
      WHERE state IN ('not-approved', 'active', 'paused');
    CREATE UNIQUE INDEX phase_sender ON phases((1)) WHERE state = 'active';
    CREATE INDEX phase_thread ON phases(thread_id);
    CREATE TABLE phase_targets (
      phase_id TEXT NOT NULL REFERENCES phases(id),
      service TEXT NOT NULL,
      fork TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN (
        'pending', 'sending', 'sent', 'applied', 'unknown', 'failed', 'left-out'
      )),
      intent_json TEXT CHECK (intent_json IS NULL OR json_valid(intent_json)),
      outcome_json TEXT CHECK (outcome_json IS NULL OR json_valid(outcome_json)),
      retirement_json TEXT CHECK (retirement_json IS NULL OR json_valid(retirement_json)),
      PRIMARY KEY (phase_id, service),
      UNIQUE (phase_id, fork),
      CHECK (state NOT IN ('sending', 'sent', 'applied', 'unknown') OR intent_json IS NOT NULL)
    ) STRICT;
    CREATE INDEX phase_target_fork ON phase_targets(fork);
  `,
  `
    CREATE TABLE phase_receipts (
      phase_id TEXT NOT NULL REFERENCES phases(id),
      event TEXT NOT NULL,
      data TEXT CHECK (data IS NULL OR json_valid(data)),
      PRIMARY KEY (phase_id, event)
    ) STRICT, WITHOUT ROWID;
  `,
];

/** Reclaims the pages a migration freed; VACUUM cannot run inside the migration transaction. */
function shrink(db: DatabaseSync): void {
  db.exec("VACUUM");
  db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
}

export function migrate(db: DatabaseSync): void {
  let shrinkAfter = false;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY) STRICT");
    const versions = db.prepare("SELECT version FROM schema_version ORDER BY version").all();
    for (const [index, row] of versions.entries()) {
      if (row.version !== index + 1 || index >= migrations.length) {
        throw new Error(`Unsupported schema version: ${row.version}`);
      }
    }
    for (const [index, migration] of migrations.entries()) {
      if (index < versions.length) continue;
      db.exec(typeof migration === "string" ? migration : migration.sql);
      db.prepare("INSERT INTO schema_version (version) VALUES (?)").run(index + 1);
      shrinkAfter ||= typeof migration !== "string" && migration.shrink;
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
  if (shrinkAfter) shrink(db);
}
