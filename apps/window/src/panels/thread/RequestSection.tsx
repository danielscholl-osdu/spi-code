// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useStore } from "zustand";
import { LinkPill } from "../../components/kit/LinkPill.js";
import { watchStore } from "../../store/watch.js";
import { requestState } from "../../threads/request-ownership.js";
import { threadStore } from "../../threads/store.js";
import type { ThreadSection } from "./section.js";
import type { ThreadTabProps } from "./tab.js";

function Request({ summary }: ThreadTabProps) {
  const snapshot = useStore(watchStore, (state) => state.snapshot);
  const request = summary?.thread.request;
  const state = useStore(
    threadStore,
    ({ threads }) => summary && requestState(threads, summary, snapshot?.body),
  );
  if (!request) return <span data-quiet="none">None yet.</span>;
  const kind = request.forge === "github" ? "pr" : "mr";
  const label =
    request.forge === "github" ? `PR #${request.requestNumber}` : `MR !${request.requestNumber}`;
  return (
    <div className="thread-request">
      <LinkPill link={{ kind, label, url: request.url }} filled />
      {state && (
        <span className="thread-field-quiet">
          {state === "owned" ? "Owned by this thread" : "Pending until the next sweep reads it"}
        </span>
      )}
    </div>
  );
}

export const REQUEST_SECTION: ThreadSection = {
  id: "request",
  label: "Request",
  Field: Request,
};
