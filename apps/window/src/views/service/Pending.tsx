// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import { navigate } from "../../app/navigation.js";
import { useForkPending } from "../../threads/PendingRequests.js";
import type { PendingRequest } from "../../threads/request-ownership.js";
import { PlaceLink, Row, Status } from "../today/parts.js";

/** A request a thread opened is a draft; one it was started on may not be. */
function partOf({ thread: { thread }, request }: PendingRequest): string {
  const github = request.forge === "github";
  if (thread.landsIn?.target === "request") return github ? "Pull request" : "Merge request";
  return github ? "Draft PR" : "Draft MR";
}

/** The requests this fork's threads opened that no row holds: dashed, in no count. */
export function Pending({
  snapshot,
  id,
  forge,
}: {
  snapshot: ViewSnapshot;
  id: string;
  forge?: "github" | "gitlab";
}) {
  const shown = useForkPending(snapshot, id, forge);
  if (!shown.length) return null;
  return (
    <section className="yours-section" data-section="pending" aria-label="Pending requests">
      <div className="yours-box">
        {shown.map((entry) => {
          const { key, thread, request } = entry;
          return (
            <Row
              key={key}
              data={{ "data-state": "pending", "data-request": request.url }}
              icon="messageCircle"
              strong
              where={partOf(entry)}
              what={<span title={request.url}>{thread.thread.title ?? "Untitled thread"}</span>}
              detail="from a thread"
              status={<Status pairs={[{ n: 1, word: "pending" }]} />}
              open={
                <PlaceLink
                  label="Thread"
                  onOpen={() => navigate({ kind: "thread", id: thread.id })}
                />
              }
            />
          );
        })}
      </div>
    </section>
  );
}
