// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Facts } from "../src/facts.js";

/** The sweep with these forks' queued library bumps read as a move to Java 25, which no sync PR folds. */
export function movingToJava(facts: Facts, forks: readonly string[]): Facts {
  const moved = structuredClone(facts);
  for (const fork of forks) {
    for (const { hunks } of moved.radar.data?.services[fork]?.queued ?? []) {
      const pom = hunks?.["pom.xml"];
      if (!hunks || !pom) continue;
      hunks["pom.xml"] = pom.map((line) =>
        line.replace(
          /<os-core-common\.version>[^<]*<\/os-core-common\.version>/,
          "<java.version>25</java.version>",
        ),
      );
    }
  }
  return moved;
}
