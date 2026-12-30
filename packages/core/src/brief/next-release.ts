// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CutRow, NextRelease, NextReleaseGroup, NextReleaseRow, ReleaseGate } from "@spi-code/contracts";
import { type ReleaseBody, releaseBodyKey } from "../collect/releases.js";
import { githubUrl, TEMPLATE_REPO } from "../config.js";
import type { CoreContext } from "../context.js";
import type { Facts } from "../facts.js";
import {
  billVersions,
  type ChangelogLine,
  changelogLines,
  FLEET_TAG,
  isBreaking,
  titleVersion,
  UPKEEP_KINDS,
  type UpkeepKind,
  upkeepKind,
} from "../model/changelog.js";
import { withoutNoise } from "../model/noise.js";
import { type ReleasePr, releasePrs, templatePrGate } from "../model/queue.js";
import { openListRead } from "../model/read-freshness.js";
import { compareVersions, monthLabel } from "../model/releases.js";
import type { ReleaseReads } from "../releases.js";
import { names, plural } from "../util.js";

export interface NextReleaseInput {
  facts: Pick<Facts, "github" | "details" | "sweep">;
  releases: ReleaseReads & { readonly bodies?: Readonly<Record<string, ReleaseBody>> };
  /** GitHub was put off, so more release PRs may be open. */
  off?: boolean;
  now: Date;
  context: CoreContext;
}

type Repo = { repo: string; name: string; service?: string };
type Released = { read: true; version?: string; at?: string } | { read: false };

const VERSION = /^v?(\d+(?:\.\d+){1,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;
const RELEASE_NOTES = githubUrl(TEMPLATE_REPO, "/blob/main/doc/src/release-notes/index.md");
const major = (version: string) => Number.parseInt(version, 10);
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function serviceName(id: string): string {
  return id.split("-").map((word) => (word === "crs" ? "CRS" : capital(word))).join(" ");
}

function fleetRepos({ fleet, stackRepo }: CoreContext): Repo[] {
  return [
    ...fleet.forks.map(({ id, repo }) => ({ repo, name: serviceName(id), service: id })),
    { repo: TEMPLATE_REPO, name: "osdu-spi" },
    { repo: stackRepo, name: "SPI Stack" },
  ];
}

/** The newest version either read holds; none only where a read proves there is none. */
function releasedOf(repo: string, { facts, releases }: NextReleaseInput): Released {
  const fact = facts.github.data?.repos[repo];
  const ledger = releases.releases[repo];
  const [newest] = [...(fact?.release ? [fact.release] : []), ...(fact?.releases ?? []), ...(ledger ?? [])]
    .flatMap(({ tag, at }) => {
      const version = VERSION.exec(tag)?.[1];
      return version ? [{ version, at }] : [];
    })
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  if (newest) return { read: true, ...newest };
  return { read: fact !== undefined || (ledger !== undefined && !releases.errors[repo]) };
}

const dayOf = (year: string, month: string, day: string, now: Date) => {
  const label = monthLabel(`${year}-${month}`);
  return `${Number(day)} ${now.getUTCFullYear() === Number(year) ? label.replace(/ \d+$/, "") : label}`;
};

function lastRelease(
  input: NextReleaseInput,
  repos: readonly Repo[],
  released: ReadonlyMap<string, Released>,
): NextRelease["last"] {
  const ledger = input.releases.releases[TEMPLATE_REPO];
  const listed = input.facts.github.data?.repos[TEMPLATE_REPO]?.releases ?? [];
  const [last] = [...(ledger ?? []), ...listed.map((release) => ({ ...release, body: undefined }))]
    .filter(({ tag }) => FLEET_TAG.test(tag))
    .sort((a, b) => b.tag.localeCompare(a.tag));
  if (!last)
    return { title: ledger && !input.releases.errors[TEMPLATE_REPO] ? "No fleet release yet" : "Last release not read" };
  const [, year = "", month = "", day = ""] = FLEET_TAG.exec(last.tag) ?? [];
  const date = dayOf(year, month, day, input.now);
  const links = { notes: RELEASE_NOTES, bill: githubUrl(TEMPLATE_REPO, `/releases/tag/${last.tag}`) };
  const bill = billVersions(last.body ?? "");
  if (!bill) return { title: `Last release ${date}`, detail: "bill not read", ...links };
  const [shared, ...others] = new Set(bill.values());
  const services = plural(bill.size, "service");
  const since = repos.flatMap(({ repo, name, service }) => {
    const own = released.get(repo);
    if (!service || !own?.read || !own.version) return [];
    const billed = bill.get(service);
    const later = billed ? compareVersions(own.version, billed) > 0 : Date.parse(own.at ?? "") > Date.parse(last.at);
    return later ? [`${name} ${own.version}`] : [];
  });
  return {
    ...(others.length === 0
      ? { title: `Last release ${shared}`, detail: `${date} · ${services}` }
      : { title: `Last release ${date}`, detail: services }),
    ...links,
    ...(since.length > 0 ? { since: `Released since: ${names(since)}.` } : {}),
  };
}

/** Waiting for a review is how every release PR waits, so only another wait is said. */
function gateOf({ pr, failures }: ReleasePr): ReleaseGate | undefined {
  const gate = templatePrGate(pr, failures);
  switch (gate.state) {
    case "open":
      return gate.detail ? { text: gate.detail, tone: "quiet" } : undefined;
    case "approved":
    case "no-reviewer":
    case "review-required":
      return undefined;
    case "failed":
    case "failed-unread":
      return { text: gate.text ?? "Failing", tone: "bad" };
    case "running":
      return { text: gate.text ?? "Checks running", tone: "work" };
    default:
      return { text: gate.text ?? "Gate not read", tone: "warn" };
  }
}
const loud = (gate: ReleaseGate | undefined) => (gate && gate.tone !== "quiet" ? { gate } : {});

const upkeepSentence = (kinds: ReadonlySet<UpkeepKind>) =>
  kinds.size === 0 ? undefined : `${capital(names(UPKEEP_KINDS.filter((kind) => kinds.has(kind))))} only.`;

type Drawn = { group: NextReleaseGroup["id"]; row: NextReleaseRow; kinds: Set<UpkeepKind> };

function changesOf(lines: readonly ChangelogLine[], scoped: boolean): NextReleaseRow["changes"] {
  const changes = new Map<string, NextReleaseRow["changes"][number]>();
  for (const line of [...lines.filter(isBreaking), ...lines.filter((line) => !isBreaking(line))]) {
    const text = scoped && line.scope ? `${line.scope}: ${line.text}` : line.text;
    const key = text.toLowerCase();
    if (!changes.has(key)) changes.set(key, { text, ...(isBreaking(line) ? { breaking: true as const } : {}) });
  }
  return [...changes.values()];
}

const KEPT = "From an earlier read";

/** Release-please leaves the changelog out of a body it cannot fit. */
const readChangelog = (body: ReleaseBody | undefined) =>
  body?.state === "read" && !/too large to preview/i.test(body.body) ? changelogLines(body.body) : undefined;

function drawnRow(
  { repo, name, service }: Repo,
  release: ReleasePr,
  { prs, kept }: { prs: number; kept: boolean },
  now: Released,
  bodies: NextReleaseInput["releases"]["bodies"],
): Drawn {
  const { pr } = release;
  const lines = readChangelog(bodies?.[releaseBodyKey(repo, pr.number, pr.headSha)]);
  const kinds = new Set<UpkeepKind>();
  const code = (lines ?? []).filter((line) => {
    const kind = upkeepKind(line, lines ?? []);
    if (kind) kinds.add(kind);
    return !kind;
  });
  const next = titleVersion(pr.title);
  const gate = gateOf(release);
  const row = {
    repo,
    name,
    ...(service ? { service } : {}),
    changes: changesOf(code, !service),
    ...(next ? { next } : {}),
    ...(next && now.read && now.version && major(next) > major(now.version) ? { major: true as const } : {}),
    pr: { number: pr.number, url: pr.url },
    openedAt: pr.createdAt,
    ...(gate ? { gate } : {}),
    ...(prs > 1 ? { several: `${prs} release PRs` } : {}),
  };
  const unread = lines ? undefined : "Changelog not read";
  const calm = lines?.length === 0 ? "No changes listed" : upkeepSentence(kinds);
  const missed = { unread: true as const };
  if (!service) {
    const note = unread ?? (code.length > 0 ? undefined : kept ? KEPT : calm);
    return { group: "shared", row: { ...row, ...(note ? { note } : {}), ...(unread ? missed : {}) }, kinds };
  }
  if (!now.read) return { group: "unread", row: { ...row, changes: [], note: "Releases not read", ...missed }, kinds };
  // A list kept from an earlier read may have gained a change since, and the repository a release.
  if (kept && (!now.version || (lines && code.length === 0)))
    return {
      group: "unread",
      row: { ...row, changes: row.changes.filter(({ breaking }) => breaking), note: KEPT, ...(unread ? missed : {}) },
      kinds,
    };
  if (!now.version)
    return {
      group: "first",
      row: {
        ...row,
        changes: row.changes.filter(({ breaking }) => breaking),
        note: unread ? "First release, changelog not read" : "First release",
        ...(unread ? missed : {}),
      },
      kinds,
    };
  if (unread) return { group: "unread", row: { ...row, note: unread, ...missed }, kinds };
  return { group: code.length > 0 ? "code" : "upkeep", row, kinds };
}

const GROUPS: ReadonlyArray<[NextReleaseGroup["id"], string]> = Object.freeze([
  ["code", "Code changes"],
  ["unread", "Changes not read"],
  ["first", "First releases"],
  ["upkeep", "Upkeep only"],
  ["shared", "Shared by every service"],
]);

function upkeepFold(drawn: readonly Drawn[]): Pick<NextReleaseGroup, "sentence" | "waits"> {
  const empty = drawn.filter(({ kinds }) => kinds.size === 0).map(({ row }) => row.name);
  const said = upkeepSentence(new Set(drawn.flatMap(({ kinds }) => [...kinds])));
  const waits = new Map<string, number>();
  for (const { row } of drawn) {
    if (!row.gate || row.gate.tone === "quiet") continue;
    waits.set(row.gate.text, (waits.get(row.gate.text) ?? 0) + 1);
  }
  return {
    sentence: [
      said,
      empty.length > 0 ? `${names(empty)} ${empty.length === 1 ? "lists" : "list"} no changes.` : undefined,
    ].filter(Boolean).join(" "),
    ...(waits.size > 0
      ? { waits: [...waits].map(([text, n]) => `${n} ${text.charAt(0).toLowerCase()}${text.slice(1)}`).join(" · ") }
      : {}),
  };
}

/** What the open release PRs would release, and the versions a release or a milestone would set. */
export function nextRelease(input: NextReleaseInput): NextRelease {
  const { facts, releases, context, now } = input;
  const repos = fleetRepos(context);
  const released = new Map(repos.map(({ repo }) => [repo, releasedOf(repo, input)]));
  const ofRepo = (repo: string) => released.get(repo) ?? { read: false as const };
  const open = releasePrs(withoutNoise(facts.github.data?.repos ?? {}).repos, facts.details.data ?? {}, context);
  const lists = repos.map((repo) => ({ ...repo, read: openListRead(repo.repo, "pulls", facts, now).kind }));
  const drawn = repos.flatMap((repo) => {
    const prs = open.filter((release) => release.repo === repo.repo);
    const read = lists.find((list) => list.repo === repo.repo)?.read;
    const kept = read !== "complete" && read !== "capped";
    return prs.map((pr) =>
      drawnRow(repo, pr, { prs: prs.length, kept }, ofRepo(repo.repo), releases.bodies));
  });
  const shared = drawn.filter(({ row }) => !row.service).length;
  const services = drawn.length - shared;
  const more = input.off || lists.some(({ read }) => read !== "complete") ? "+" : "";
  const said = (kind: (typeof lists)[number]["read"], words: string) => {
    const own = lists.filter(({ read }) => read === kind).map(({ name }) => name);
    return own.length === 0 ? [] : [own.length === lists.length ? `${words}.` : `${words}: ${names(own)}.`];
  };
  const unread = [
    ...said("unread", "Release PRs not read"),
    ...said("capped", "Release PRs not all read"),
    ...said("retained", "Release PRs from an earlier read"),
  ];
  const empty = lists.every(({ read }) => read === "unread")
    ? undefined
    : more ? "No release PRs found." : "No release PRs open.";
  const highest = repos.reduce<number | undefined>((top, { repo }) => {
    const own = ofRepo(repo);
    return top === undefined || !own.read ? undefined : Math.max(top, own.version ? major(own.version) : 0);
  }, 0);
  const milestone = highest === undefined ? undefined : `${highest + 1}.0.0`;
  const nowOf = (repo: string) => {
    const own = ofRepo(repo);
    return own.read ? (own.version ?? "none") : "not read";
  };
  return {
    last: lastRelease(input, repos, released),
    ...(drawn.length > 0
      ? {
          count: `${drawn.length}${more} release ${drawn.length === 1 && !more ? "PR" : "PRs"} open, ${[
            ...(services > 0 ? [plural(services, "service")] : []),
            ...(shared > 0 ? [`${shared} shared`] : []),
          ].join(" and ")}`,
        }
      : {}),
    unread,
    groups: GROUPS.flatMap(([id, title]) => {
      const own = drawn.filter(({ group }) => group === id);
      if (own.length === 0) return [];
      return [{ id, title, rows: own.map(({ row }) => row), ...(id === "upkeep" ? upkeepFold(own) : {}) }];
    }),
    ...(drawn.length === 0 && empty ? { empty } : {}),
    release: repos.flatMap<CutRow>(({ repo, name }) => {
      const own = drawn.filter(({ row }) => row.repo === repo).map(({ row }) => row);
      const [first] = own;
      if (!first) return [];
      return [{
        repo,
        name,
        now: nowOf(repo),
        next: first.several ?? first.next ?? "not known",
        ...loud(own.find(({ gate }) => loud(gate).gate)?.gate),
      }];
    }),
    milestone: {
      title: milestone ? `Milestone ${milestone}` : "Milestone",
      note: "Cut a milestone after OSDU freezes a release.",
      rows: repos.map(({ repo, name }) => ({ repo, name, now: nowOf(repo), next: milestone ?? "not known" })),
    },
  };
}
