// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { todayMembers } from "@spi-code/contracts";
import { useMemo } from "react";
import { useStore } from "zustand";
import { treeServices } from "../app/queue.js";
import type { IconName } from "../components/icons/Icon.js";
import { todayContent } from "../components/opened-body/content.js";
import { askTarget } from "../components/opened-body/OpenedBody.js";
import { watchStore } from "../store/watch.js";
import { threadOwningRequest } from "./request-ownership.js";
import { type AskTarget, threadStore } from "./store.js";
import type { PlaceOption } from "./types.js";

const TODAY = { label: "Today", destination: { kind: "today" } } as const;
const ROWS = 3;
interface Choice {
  target: AskTarget;
  icon: IconName;
  detail?: string;
}

/** The places the host packs, by the id it knows them as. */
const PLACES: readonly Choice[] = [
  { target: { subject: "place:program", label: "Today" }, icon: "sun" },
  { target: { subject: "place:upstream", label: "Upstream" }, icon: "upstream" },
  { target: { subject: "place:engineering-system", label: "Template" }, icon: "layers" },
  { target: { subject: "place:environment", label: "Stack" }, icon: "server" },
  { target: { subject: "place:releases", label: "Releases" }, icon: "tag" },
  { target: { subject: "place:security", label: "Security" }, icon: "shield" },
];

/** What a message can carry: the scope's rows that need the operator and no thread has, then the places and the other services. */
export function usePlaces(scope: string | undefined): {
  places: readonly PlaceOption[];
  targetOf(id: string): AskTarget | undefined;
} {
  const body = useStore(watchStore, (watch) => watch.snapshot?.body);
  const threads = useStore(threadStore, (state) => state.threads);
  return useMemo(() => {
    const rows = todayMembers({ lines: body?.briefing.lines })
      .filter(({ member }) => member.fork === scope)
      .flatMap(({ line, member }): Choice[] => {
        const target = askTarget(todayContent({ line, member, items: [], place: TODAY }));
        return target && !threadOwningRequest(threads, target.subject, target.urls)
          ? [{ target: { ...target, label: line.headline }, icon: "inbox", detail: "Needs you" }]
          : [];
      })
      .slice(0, ROWS);
    const others = treeServices(body?.tree)
      .filter((id) => id !== scope)
      .map(
        (id): Choice => ({
          target: { subject: `service:${id}`, label: id, scope: id },
          icon: "box",
        }),
      );
    const choices = new Map(
      [...rows, ...PLACES, ...others].map((choice) => [choice.target.subject, choice]),
    );
    return {
      places: [...choices.values()].map(({ target, icon, detail }) => ({
        id: target.subject,
        label: target.label,
        icon,
        ...(detail ? { detail } : {}),
      })),
      targetOf: (id) => choices.get(id)?.target,
    };
  }, [scope, body, threads]);
}
