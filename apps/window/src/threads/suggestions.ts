// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { todayMembers, type ViewSnapshot } from "@spi-code/contracts";
import { PROGRAM } from "./scopes.js";

const SHOWN = 3;

/** First questions for a scope, from what the sweep read of it; each fills the composer and sends nothing. */
export function suggestions(scope: string, body: ViewSnapshot | null | undefined): string[] {
  if (scope === PROGRAM)
    return [
      "What needs me today?",
      "Which services are ready to release?",
      "What is stopping the pull requests that wait?",
    ];
  if (scope === "template")
    return [
      "What is the state of the template rollout?",
      "Which forks are behind the template, and why?",
    ];
  if (scope === "environment")
    return ["What is running on the stack?", "What is stopping the next deployment?"];
  const release = body?.releases.today?.versions.find(({ service }) => service === scope)?.proposed;
  const row = todayMembers({ lines: body?.briefing.lines }).find(
    ({ member }) => member.fork === scope,
  )?.line.headline;
  return [
    `Give me a state on my ${scope} service`,
    release ? `What is stopping the ${release.replace(/^v/u, "")} release?` : undefined,
    row ? `Look at "${row}" and tell me what to do` : undefined,
    `What changed upstream for ${scope}?`,
  ]
    .filter((words) => words !== undefined)
    .slice(0, SHOWN);
}
