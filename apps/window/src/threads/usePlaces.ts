// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { todayMembers } from "@spi-code/contracts";
import { useMemo } from "react";
import { useStore } from "zustand";
import { treeServices } from "../app/queue.js";
import { todayContent } from "../components/opened-body/content.js";
import { askTarget } from "../components/opened-body/OpenedBody.js";
import { watchStore } from "../store/watch.js";
import { threadOwningRequest } from "./request-ownership.js";
import { type AskTarget, threadStore } from "./store.js";
import type { PlaceOption } from "./types.js";

const TODAY = { label: "Today", destination: { kind: "today" } } as const;
const ROWS = 3;
/** The pages the host packs, by the id it knows them as. */
const PAGES: readonly AskTarget[] = [
  { subject: "place:program", label: "Today" },
  { subject: "place:upstream", label: "Upstream" },
  { subject: "place:engineering-system", label: "Template" },
  { subject: "place:environment", label: "Stack" },
  { subject: "place:releases", label: "Releases" },
  { subject: "place:security", label: "Security" },
];
const servicePage = (id: string): AskTarget => ({ subject: `service:${id}`, label: id, scope: id });

/** What a message can carry: the scope's rows that need the operator and no thread has, then the pages. */
export function usePlaces(scope: string | undefined): {
  places: readonly PlaceOption[];
  targetOf(id: string): AskTarget | undefined;
} {
  const body = useStore(watchStore, (watch) => watch.snapshot?.body);
  const threads = useStore(threadStore, (state) => state.threads);
  return useMemo(() => {
    const rows = todayMembers({ lines: body?.briefing.lines })
      .filter(({ member }) => member.fork === scope)
      .flatMap(({ line, member }) => {
        const target = askTarget(todayContent({ line, member, items: [], place: TODAY }));
        return target && !threadOwningRequest(threads, target.subject, target.urls)
          ? [{ target: { ...target, label: line.headline }, detail: "Needs you" }]
          : [];
      })
      .slice(0, ROWS);
    const services = treeServices(body?.tree);
    const own = services.filter((id) => id === scope);
    const pages = [
      ...own.map(servicePage),
      ...PAGES,
      ...services.filter((id) => id !== scope).map(servicePage),
    ].map((target) => ({ target, detail: "Page" }));
    const all = [...rows, ...pages];
    const targets = new Map(all.map(({ target }) => [target.subject, target]));
    return {
      places: [...targets.values()].map(({ subject, label }) => ({
        id: subject,
        label,
        detail: all.find(({ target }) => target.subject === subject)?.detail ?? "",
      })),
      targetOf: (id) => targets.get(id),
    };
  }, [scope, body, threads]);
}
