// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { upstreamRowSubject, type ViewSnapshot } from "@spi-code/contracts";
import { todayContent } from "../../components/opened-body/content.js";
import { askTarget } from "../../components/opened-body/OpenedBody.js";
import type { AskTarget } from "../../threads/store.js";

const ORIGIN = "Started from Upstream";

export function upstreamAskTarget(snapshot: ViewSnapshot, id: string): AskTarget | null {
  const { upstreamPlace, briefing } = snapshot;
  const subject = upstreamRowSubject(upstreamPlace, briefing.lines, id);
  if (!subject) return null;
  if (subject.kind === "today") {
    const target = askTarget(
      todayContent({
        line: subject.line,
        member: subject.member,
        items: [...briefing.focus, ...briefing.rest],
        place: { label: "Today", destination: { kind: "today" } },
      }),
    );
    return target && { ...target, origin: ORIGIN };
  }
  const { fork, row, stage } = subject;
  return {
    subject: id,
    label: `${fork} · ${subject.kind === "mr" ? `MR !${subject.iid}` : stage.label}`,
    scope: fork,
    origin: ORIGIN,
    ...(subject.kind === "mr" && row.link?.kind === "mr" ? { urls: [row.link.url] } : {}),
  };
}
