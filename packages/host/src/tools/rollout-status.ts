// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutBar, RolloutPage } from "@spi-code/contracts";
import { z } from "zod";
import { buildGatedTool } from "./registry.js";
import { SPI_RESULT_BYTE_BUDGET, type TurnToolOffer } from "./spi-reads.js";
import { ROLLOUT_STATUS } from "./tool-names.js";

const metadata = { name: ROLLOUT_STATUS, tier: "Read", milestone: "M4" } as const;
const NOTHING =
  "SPI Code has no template rollout to show. Either nothing is rolling out or GitHub was not read; this does not say which.";
const OPENING =
  "GitHub has not been read in full for this commit, so no fork's state, count or activity is known yet.";
const TOO_LONG = "The rollout is too long to give here.";

/** A press as the page draws it: a link opens, and a button is there only while it can send. */
function pressOf(press: RolloutBar["press"], sends: boolean) {
  if (press?.verb === "open") return press.url ? { link: `${press.label} ${press.url}` } : {};
  return press && sends ? { button: press.off ? `${press.label} (not now)` : press.label } : {};
}

function forkOf({ service, word, slow, facts, pr, run, press }: RolloutBar, sends: boolean) {
  return {
    service,
    state: word,
    ...(slow ? { slow } : {}),
    ...(facts.length ? { facts: facts.map(({ label, text }) => `${label}: ${text}`) } : {}),
    ...(pr ? { pr: pr.url } : {}),
    ...(run ? { failedRun: run.url } : {}),
    ...pressOf(press, sends),
  };
}

export interface RolloutStatusHost {
  page(): RolloutPage | undefined;
  redact(value: unknown): unknown;
}

export function rolloutStatus(host: RolloutStatusHost) {
  const page = host.page();
  if (!page) return JSON.stringify({ read: "not read", reason: NOTHING });
  const { target, readAt, headline, done, total, auto, next, undo, approving, time, sends } = page;
  const commit = { commit: target.short, url: target.url };
  if (!readAt) return JSON.stringify(host.redact({ read: "not read", reason: OPENING, ...commit }));
  const unread = page.bars.flatMap(({ state, service }) => (state === "not-read" ? service : []));
  // The page also says "Not read" once osdu-spi has moved past what the forks were read against.
  if (!unread.length && headline.icon === "reading") unread.push("osdu-spi's newest commit");
  const forks = page.bars.map((bar) => ({ done: bar.state === "done", row: forkOf(bar, sends) }));
  const activity = page.activity.slice(0, 10);
  for (;;) {
    const text = JSON.stringify(
      host.redact({
        read: unread.length ? "partly read" : "read",
        readAt,
        ...(unread.length ? { notRead: unread } : {}),
        ...commit,
        headline: headline.text,
        done: `${done} of ${total}`,
        ...(sends
          ? {
              auto: auto.stopped ? "stopped" : auto.on ? "on" : "off",
              ...(undo ? { waitingOutUndo: undo.label } : {}),
              ...(next && !undo && !approving
                ? { next: `${next.press.label} (${next.service})` }
                : {}),
            }
          : { readOnly: true }),
        ...(approving ? { approving: `${approving.done} of ${approving.total}` } : {}),
        time,
        forks: forks.map(({ row }) => row),
        ...(forks.length < page.bars.length
          ? { forksLeftOut: page.bars.length - forks.length }
          : {}),
        activity,
      }),
    );
    if (Buffer.byteLength(text) <= SPI_RESULT_BYTE_BUDGET) return text;
    if (activity.pop()) continue;
    const long =
      forks.filter(({ done, row }) => done && row.facts).at(-1) ??
      forks.filter(({ row }) => row.facts).at(-1);
    if (long) delete long.row.facts;
    else if (!forks.pop()) return JSON.stringify({ read: "not read", reason: TOO_LONG });
  }
}

/** What the Rollout page shows, offered in every thread. */
export function rolloutStatusOffers(host: RolloutStatusHost): TurnToolOffer[] {
  const description =
    "The template rollout as the Rollout page shows it: the commit, how many forks are done, each fork's state, pull request and failed run, whether Auto is on, and the last activity.";
  return [
    {
      description: { name: ROLLOUT_STATUS, tier: "Read", description },
      bind: () =>
        buildGatedTool(
          metadata,
          z.strictObject({}),
          undefined,
          async () => rolloutStatus(host),
          description,
        ),
    },
  ];
}
