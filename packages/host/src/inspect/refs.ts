// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import type { QueueItem } from "@spi-code/core";
import { UPSTREAM_ITEM, UPSTREAM_PREFIX } from "@spi-code/core";
import { recordedRuns } from "../watch/recorded-runs.js";
import { HOLD_PREFIX, RUN_PREFIX } from "./prefixes.js";
import type { InspectScope } from "./resolve.js";

const GITHUB =
  /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(pull|actions\/runs)\/([1-9]\d*)(?:[/?#].*)?$/iu;
const PULL = /^pr:([\w.-]+\/[\w.-]+)[#:]([1-9]\d*)$/iu;

type Reference = { readonly kind: "pull" | "run"; readonly repo: string; readonly number: string };

/** A pull request or run by its GitHub URL, or a pull request as `pr:owner/repo#n`. */
export function parseReference(text: string): Reference | undefined {
  const url = GITHUB.exec(text.trim());
  if (url?.[1] && url[2] && url[3])
    return { kind: url[2].toLowerCase() === "pull" ? "pull" : "run", repo: url[1], number: url[3] };
  const pull = PULL.exec(text.trim());
  return pull?.[1] && pull[2] ? { kind: "pull", repo: pull[1], number: pull[2] } : undefined;
}

/** The inspect id of the item whose subject is this pull request or run, or nothing when none is. */
export function resolveReference(
  { snapshot, model, deps }: InspectScope,
  reference: Reference,
): string | undefined {
  const { kind, repo, number } = reference;
  const path = `https://github.com/${repo}/${kind === "pull" ? "pull" : "actions/runs"}/${number}`;
  const subject = path.toLowerCase();
  const is = (url: string | undefined) => {
    const at = url?.toLowerCase();
    return at === subject || at?.startsWith(`${subject}/`) === true;
  };
  const { items } = model.queue;
  if (kind === "run") {
    const run = recordedRuns(snapshot.facts, deps.ctx.stackRepo).find((hit) => is(hit.run.url));
    if (run) return `${RUN_PREFIX}${run.run.id}`;
  }
  const own = items.find((item) => is(item.url));
  if (own) return own.id;
  const line = snapshot.view.briefing.repositories.rows
    .flatMap((row) => row.sections.flatMap(({ lines }) => lines))
    .find((entry) => is(entry.url));
  if (line?.id) return line.id;
  const folds = ({ cause, effects }: QueueItem) =>
    [...cause, ...effects].some(({ url }) => is(url));
  return items.find(folds)?.id;
}

const REPOSITORY_ROW: Readonly<Record<string, string>> = {
  template: "repo:osdu-spi",
  environment: "repo:osdu-spi-stack",
};

/** Ids the saved view gives this thread's scope, its own items first; some may not resolve. */
export function scopeIds(view: ViewSnapshot, scope: string): string[] {
  const { briefing } = view;
  const items = [...briefing.focus, ...briefing.rest];
  const members = (briefing.lines ?? []).flatMap((line) => line.members);
  if (scope === "program")
    return [
      ...new Set([
        ...items.map(({ id }) => id),
        ...members.map(({ id }) => id),
        UPSTREAM_ITEM,
        ...view.releases.lines.map(({ id }) => id),
      ]),
    ];
  const row = REPOSITORY_ROW[scope] ?? `repo:${scope}`;
  const name = row.slice("repo:".length);
  const lanes = scope === "environment" ? briefing.environment.lanes : [];
  const service = view.services?.find((entry) => entry.service === scope);
  return [
    ...new Set([
      ...items.filter((item) => item.scope === name).map(({ id }) => id),
      ...members.filter(({ fork }) => fork === name).map(({ id }) => id),
      ...(service
        ? [
            ...(view.stations.find((entry) => entry.service === scope)?.stations ?? []).flatMap(
              ({ inspect }) => inspect ?? [],
            ),
            ...["open", "queued", "synced"].map((stage) => `${UPSTREAM_PREFIX}${stage}:${scope}`),
            `${UPSTREAM_PREFIX}${scope}`,
          ]
        : []),
      ...lanes.flatMap(({ id: lane, events }) =>
        events.map(({ id }) => `${lane === "holds" ? HOLD_PREFIX : RUN_PREFIX}${id}`).slice(-3),
      ),
      row,
      ...(briefing.repositories.rows.find(({ id }) => id === row)?.sections ?? []).flatMap(
        ({ lines }) => lines.flatMap(({ id }) => id ?? []),
      ),
      ...(service?.runs ?? []).map(({ id }) => id),
    ]),
  ];
}
