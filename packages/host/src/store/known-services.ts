// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { DatabaseSync } from "node:sqlite";
import { type ServiceDef, servicesSchema } from "@spi-code/core";

export function createKnownServiceStore(db: DatabaseSync) {
  const select = db.prepare("SELECT definition FROM known_services WHERE fleet = ? ORDER BY rowid");
  const upsert = db.prepare(`
    INSERT INTO known_services (fleet, id, definition) VALUES (?, ?, ?)
    ON CONFLICT(fleet, id) DO UPDATE SET definition = excluded.definition
  `);

  return {
    list(fleet: string): readonly ServiceDef[] {
      return servicesSchema.parse(
        select.all(fleet).map(({ definition }) => JSON.parse(String(definition))),
      );
    },
    remember(fleet: string, services: readonly ServiceDef[]): void {
      for (const service of services) upsert.run(fleet, service.id, JSON.stringify(service));
    },
  };
}
