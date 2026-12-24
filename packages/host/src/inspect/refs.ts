// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { InspectResult, ViewSnapshot } from "@spi-code/contracts";
import type { QueueItem } from "@spi-code/core";
import { classifyRolloutForks, UPSTREAM_ITEM, UPSTREAM_PREFIX } from "@spi-code/core";
import { recordedRuns } from "../watch/recorded-runs.js";
import { HOLD_PREFIX, RUN_PREFIX } from "./prefixes.js";
import type { InspectScope } from "./resolve.js";
import { webUrl } from "./shared.js";

const GITHUB =
  /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(pull|actions\/runs)\/([1-9]\d*)(?:[/?#].*)?$/iu;
const PULL = /^pr:([\w.-]+\/[\w.-]+)[#:]([1-9]\d*)$/iu;

type Reference = { readonly kind: "pull" | "run"; readonly repo: string; readonly number: string };

/** A pull request or run by its GitHub URL, or a pull request as `pr:owner/repo#n`. */
function parseReference(text: string): Reference | undefined {
  const url = GITHUB.exec(text.trim());
  if (url?.[1] && url[2] && url[3])
    return { kind: url[2].toLowerCase() === "pull" ? "pull" : "run", repo: url[1], number: url[3] };
  const pull = PULL.exec(text.trim());
  return pull?.[1] && pull[2] ? { kind: "pull", repo: pull[1], number: pull[2] } : undefined;
}

/** The item that answers a reference, and the pull request asked for when that item holds many. */
export interface Resolved {
  readonly id: string;
  readonly pull?: InspectResult["related"][number];
}

const ROLLOUT = "rollout";

/** The rollout, with the one template pull request that was asked for. */
function rolloutPull(
  { model }: InspectScope,
  asked: (service: string, url: string) => boolean,
): Resolved | undefined {
  if (!model.rollout || !model.queue.items.some(({ id }) => id === ROLLOUT)) return undefined;
  for (const { fork, state } of classifyRolloutForks(model.rollout)) {
    const pull = [fork.pr, fork.merged].find((entry) => entry && asked(fork.service, entry.url));
    if (pull)
      return {
        id: ROLLOUT,
        pull: {
          text: `${fork.service}: template sync PR #${pull.number}`,
          state: pull === fork.pr ? state.replace("-", " ") : "merged",
          ...webUrl(pull.url),
        },
      };
  }
  return undefined;
}

/** The item for a pull request, a run, or a rollout's member id; nothing when no item holds it. */
export function resolveReference(scope: InspectScope, asked: string): Resolved | undefined {
  const member = asked.startsWith(`${ROLLOUT}:`) ? asked.slice(ROLLOUT.length + 1) : undefined;
  if (member) return rolloutPull(scope, (service) => service === member);
  const reference = parseReference(asked);
  if (!reference) return undefined;
  const { snapshot, model, deps } = scope;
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
    if (run) return { id: `${RUN_PREFIX}${run.run.id}` };
  }
  const own = items.find((item) => is(item.url));
  if (own) return own;
  const owner = (snapshot.view.briefing.lines ?? [])
    .flatMap(({ members }) => members)
    .find((entry) => is(entry.subject));
  const held = owner && items.find(({ id }) => id === owner.id || owner.ids.includes(id));
  if (held) return held;
  const line = snapshot.view.briefing.repositories.rows
    .flatMap((row) => row.sections.flatMap(({ lines }) => lines))
    .find((entry) => is(entry.url));
  if (line?.id) return { id: line.id };
  const pull = rolloutPull(scope, (_service, url) => is(url));
  if (pull) return pull;
  const folds = ({ cause, effects }: QueueItem) =>
    [...cause, ...effects].some(({ url }) => is(url));
  return items.find(folds);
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
