// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CoreContext } from "../context.js";
import type { Judgement } from "../rollout.js";
import type { FailureClass } from "./attribution.js";
import type { ItemKind, QueueItem } from "./queue.js";
import { APP_VOICE, type Voice } from "../voice.js";
import { pullFailure } from "./reason.js";
import { rerunNext } from "./rerun-rule.js";

export type ItemClass =
  | FailureClass
  | "PORT"
  | "SECURITY"
  | "ROLLOUT"
  | "INCIDENT"
  | "GATE"
  | "READY";

// A fork whose upstream filter already lists a halted entry, and what its rule says.
export interface ListedEntry {
  fork: string;
  verdict?: string;
}

export function itemClass(item: QueueItem): ItemClass {
  return item.cls ?? (item.incident ? "INCIDENT" : item.rung === 1 ? "GATE" : "READY");
}

export const CLASS_VERB: Readonly<Record<
  FailureClass | "PORT" | "SECURITY" | "ROLLOUT" | "INCIDENT",
  string
>> = Object.freeze({
  HALT: "Classify entry",
  TOOLCHAIN: "Absorb toolchain",
  BUILD: "Investigate",
  TEST: "Investigate",
  INFRA: "Investigate",
  UNREAD: "Investigate",
  POLICY: "Investigate",
  ENV: "Re-run lanes",
  ACCESS: "Open run, Open PR",
  PORT: "Port",
  SECURITY: "Review alerts",
  ROLLOUT: "Open the rollout",
  CONFLICT: "Investigate, then Dispatch cascade",
  INCIDENT: "Investigate",
});

// Gates and ready work carry no failure class; their verb follows the kind.
const KIND_VERB: Readonly<Partial<Record<ItemKind, string>>> = Object.freeze({
  stack: "Re-dispatch",
  maintenance: "Re-dispatch",
  cascade: "Investigate, then Dispatch cascade",
  approvals: "Approve runs",
  gate1: "Review on GitHub",
  gate2: "Merge",
  labels: "Review on GitHub",
  "template-set": "Review, then Roll out",
  releases: "Review on GitHub",
  "template-pr": "Review on GitHub",
  "stack-release": "Review on GitHub",
  bump: "Merge",
});

export function verbOf(item: QueueItem): string {
  if (item.kind === "radar") return item.cls === "TOOLCHAIN" ? "Absorb toolchain" : "Pre-classify";
  const byKind = KIND_VERB[item.kind];
  if (byKind && (!item.cls || item.cls === "ENV"))
    return item.handled === undefined ? byKind : "Wait";
  return CLASS_VERB[item.cls ?? "INCIDENT"];
}

function list(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function fact(item: QueueItem, label: string): string | undefined {
  return item.cause.find((f) => f.label === label)?.value;
}

function haltNext(item: QueueItem, listed: readonly ListedEntry[]): string {
  const entries = item.halt?.entries ?? [];
  const rule = `Add a rule for ${entries.length > 0 ? list(entries) : "the entry"} to .github/upstream-filter.yml, then dispatch sync`;
  const byVerdict = new Map<string, string[]>();
  for (const e of listed) {
    const forks = byVerdict.get(e.verdict ?? "a rule") ?? [];
    if (!forks.includes(e.fork)) forks.push(e.fork);
    byVerdict.set(e.verdict ?? "a rule", forks);
  }
  const copies = [...byVerdict].map(
    ([verdict, forks]) =>
      `${list(forks)} ${forks.length === 1 ? "lists" : "list"} it as ${verdict}`,
  );
  return copies.length > 0 ? `${rule} · ${copies.join("; ")}` : rule;
}

function failureNext(item: QueueItem, voice: Voice): string {
  return failedCheckNext(item.cls, fact(item, "check"), fact(item, "reason"), voice);
}

/** What to do about a failed check or job, from its class and the reason that was read, if any. */
export function failedCheckNext(
  cls: QueueItem["cls"], check: string | undefined, reason = "", voice: Voice = APP_VOICE,
): string {
  switch (cls) {
    case "TOOLCHAIN": {
      const want = /allowed range \[(\d+)/.exec(reason)?.[1];
      return want
        ? `Move the fork's Java pin to ${want}, the version upstream now requires`
        : "Move the fork's Java or library pin to what upstream now requires";
    }
    case "TEST": {
      const suites = /failed suites?: (.+)$/i.exec(reason)?.[1];
      return suites
        ? `Open the Prove log for the ${list(suites.split(/,\s*/))} ${suites.includes(",") ? "suites" : "suite"}`
        : `Open the failed job${check ? ` (${check})` : ""} for the failing tests`;
    }
    case "INFRA":
      return `Re-run ${check ?? "the check"} on GitHub; it failed on the network, not the code`;
    case "ACCESS": {
      const pull = pullFailure(reason);
      return pull
        ? `The fork's own image ${pull.image} cannot be pulled (${pull.code}); the stack is not the cause`
        : "The fork's own image cannot be pulled; the stack is not the cause";
    }
    case "UNREAD":
      return `Open the failed check on GitHub; ${voice.name} could not read its job`;
    case "CONFLICT":
      return "Resolve the conflict named in the issue on the fork, then dispatch the cascade";
    default:
      return `Open the failed job${check ? ` (${check})` : ""}; ${reason ? "the reason is in the cause above" : "no reason was read"}`;
  }
}

function radarNext(item: QueueItem): string {
  if (item.cls !== "TOOLCHAIN") {
    const entries = item.halt?.entries ?? [];
    return `Pre-classify: add ${entries.length > 0 ? list(entries) : "the entry"} to ${fact(item, "map") ?? "its map"} in .github/upstream-filter.yml before the next Sync Upstream`;
  }
  const value = fact(item, "value") ?? "";
  const java = /^Java (\d+)$/.exec(value)?.[1];
  return java
    ? `Move the fork's Java pin to ${java} before the next Sync Upstream carries it`
    : `Absorb ${value || "the toolchain move"} on the fork before the next Sync Upstream carries it`;
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

const RERUN_ONCE = "re-run the failed jobs once, after the other lanes drain";

// An environment failure is re-run once; anything else stops the line and is fixed in the template.
function judgedNext(item: QueueItem, j: Judgement, voice: Voice): string {
  if (j.response === "stop") {
    const first =
      item.kind === "lanes" ? "read why the lanes failed" : lowerFirst(failureNext(item, voice));
    return `Stop the line${j.note ? ` (${j.note})` : ""}: ${first}, then fix it forward in the template; no re-run`;
  }
  if (item.kind === "lanes" && !item.note) {
    return `Wait for the stack to read deployable, then ${RERUN_ONCE}`;
  }
  return `${RERUN_ONCE.replace(/^r/, "R")}`;
}

/** Who makes an item's next move: the operator, or a run, the environment or a schedule. */
export type Actor = "operator" | "system";

const waitsOnRun = (item: QueueItem) => item.text.includes(" now");

/** Who makes the item's next move: the system when its words are to wait, else the operator. */
export function nextActor(item: QueueItem): Actor {
  const judged = item.judgement && (item.kind === "lanes" || item.kind === "template-red");
  if (judged && item.judgement?.response === "stop") return "operator";
  if (item.kind === "lanes") return item.note ? "operator" : "system";
  if (item.kind === "stack")
    return (item.handled ?? waitsOnRun(item)) ? "system" : "operator";
  return "operator";
}

// What a person does to clear the item, in the words of its verb.
export function nextText(
  item: QueueItem,
  listed: readonly ListedEntry[] = [],
  voice: Voice = APP_VOICE,
  words?: CoreContext["words"],
): string {
  if (item.judgement && (item.kind === "lanes" || item.kind === "template-red")) {
    return judgedNext(item, item.judgement, voice);
  }
  if (item.kind === "main" && item.rerun) {
    return rerunNext(item.rerun, failureNext(item, voice), "main");
  }
  switch (item.kind) {
    case "halt":
      return haltNext(item, listed);
    case "stack":
      if (item.words) return item.words.step;
      if (item.handled !== undefined) return "Wait for the run in flight";
      return waitsOnRun(item)
        ? "Wait for the run in flight; if it fails, fix its cause and re-dispatch"
        : "Fix the cause the last attempt names, then re-dispatch it";
    case "maintenance":
      if (item.words) return item.words.step;
      return words === "app"
        ? "Re-dispatch the Refresh, Upgrade or Reset that left it in maintenance"
        : "Re-dispatch the lifecycle run that clears maintenance";
    case "lanes":
      return item.note
        ? "Re-run the fork lanes that failed while the stack was down"
        : "Wait for the stack to read deployable, then re-run the lanes it failed";
    case "lane-deploy":
      return "Open the fork's deployment history and its workflow run to diagnose the failure";
    case "sync-run": {
      if (item.text === "Sync failed") return "Open the failed Sync Upstream run and fix what stopped it";
      const issue = item.cause.find((f) => f.label === "issue")?.value.split(" · ")[0];
      return issue
        ? `Read halt issue ${issue}, then open the failed Sync Upstream run`
        : "Open the failed Sync Upstream run; no halt issue says why it stopped";
    }
    case "cascade-missed":
      return "Start Cascade Integration, or check the last Cascade Monitor run";
    case "cascade":
      return "Fix what stopped the cascade, clear the tracking issue's label, then dispatch the cascade";
    case "template-run":
      return "Open the failed Sync Template run so template changes reach the fork again";
    case "template-main":
      return "Open the failed run on osdu-spi main and fix it forward there";
    case "approvals":
      return "Read each outside PR's diff, then approve its runs below";
    case "labels":
      return "Apply the template's label changes by hand, then close the issue";
    case "template-set":
      return "Review the template-sync PRs on GitHub; Roll out merges the reviewed ones together";
    case "rollout":
      return "Open the rollout in the inspector; its Next step names the press";
    case "releases":
      return "Review each release PR on GitHub and merge it to publish the release";
    case "bump":
      return "Merge the env bump PR on GitHub to start env-upgrade";
    case "radar":
      return radarNext(item);
    case "security": {
      const fix = fact(item, "fix");
      const pr = item.cause.find((f) => f.label === "PR")?.value;
      if (pr)
        return `Review ${pr.replace(", opened by Dependabot", "")}, Dependabot's update for it`;
      if (fix === undefined) return "Review the flagged code and fix it";
      if (/^no fixed release/.test(fix))
        return "No fixed release is published; replace the dependency or record the accepted risk";
      return /^first patched/.test(fix)
        ? `Upgrade it in each repository's fork-owned manifest; ${fix}`
        : `Upgrade to ${fix} in the fork-owned manifest`;
    }
    case "port": {
      const first = /!(\d+) \(([^)]+)\)/.exec(fact(item, "owed") ?? "");
      return `Port ${first ? `!${first[1]}` : "the MR"} into ${first?.[2] ?? "the fork-owned tree"}; cite the MR URL in the PR body`;
    }
  }
  if (item.cls && item.cls !== "ENV") return failureNext(item, voice);
  switch (item.kind) {
    case "gate1":
      return "Review the sync PR on GitHub and merge it";
    case "gate2":
      return "Approve the release/upstream PR and merge it with a merge commit, never a squash";
    case "template-pr":
      return item.prClass === "release"
        ? "Review the release PR on GitHub; the rollout keeps its target"
        : "Review the PR on GitHub; every fork takes it at the next Sync Template";
    case "stack-release":
      return "Review the release PR on GitHub and merge it";
    default:
      return failureNext(item, voice);
  }
}
