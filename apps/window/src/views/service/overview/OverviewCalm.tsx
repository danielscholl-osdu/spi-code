// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceView } from "@spi-code/contracts";
import { navigate } from "../../../app/navigation.js";
import { clockTime } from "../../../time.js";
import { CALM, CALM_PARTIAL, Calm } from "../../today/calm.js";
import type { TabProps } from "../tabs.js";
import { waitingThreads } from "../threads.js";

/** The line above Overview's sections when nothing in them needs action. */
export function OverviewCalm({
  id,
  snapshot,
  threads,
  reading,
  calm,
}: Pick<TabProps, "id" | "snapshot" | "threads" | "reading"> & {
  calm: ServiceView["overview"]["calm"];
}) {
  if (!calm) return null;
  const waiting = waitingThreads(threads, id);
  return (
    <>
      {waiting > 0 && (
        <button
          type="button"
          className="service-waiting"
          onClick={() => navigate({ kind: "service", id, tab: "threads" })}
        >
          {waiting} {waiting === 1 ? "thread" : "threads"} waiting ›
        </button>
      )}
      {calm === "partial" ? (
        <Calm line={{ text: CALM_PARTIAL, aside: "partial read", mark: "alert" }} />
      ) : (
        waiting === 0 && (
          <Calm
            line={{
              text: CALM,
              mark: "tick",
              ...(reading
                ? { aside: `as of ${clockTime(snapshot.sweptAt, { hint: false })}` }
                : {}),
            }}
          />
        )
      )}
    </>
  );
}
