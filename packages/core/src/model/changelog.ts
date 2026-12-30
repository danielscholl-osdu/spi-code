// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

/** One entry of a release-please changelog, under the heading it was filed at. */
export interface ChangelogLine {
  heading: string;
  text: string;
  scope?: string;
  /** The full commit the entry links to. */
  sha?: string;
}

/** osdu-spi's own versions and the fleet's releases share one list; only the first are versions. */
export const FLEET_TAG = /^fleet-(\d{4})\.(\d{2})\.(\d{2})$/;

const ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", amp: "&",
});

// Links, commit refs and PR numbers are for maintainers; consumers read the sentence.
export function plainLine(text: string): string {
  return text
    .replace(/\s*\(\[[0-9a-f]{7,40}\]\([^)]*\)\)/gi, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\s*\((#\d+[,\s]*)+\)/g, "")
    .replace(/^(\[[^\]]+\]\s*)+/, "")
    .replace(/&(lt|gt|quot|#39|apos|amp);/g, (whole, name: string) => ENTITIES[name] ?? whole)
    .replace(/\s+/g, " ")
    .trim();
}

export function changelogLines(body: string): ChangelogLine[] {
  const out: ChangelogLine[] = [];
  let heading: string | undefined;
  for (const raw of body.split("\n")) {
    const head = /^(#{2,4})\s+(.*)$/.exec(raw);
    if (head) {
      heading = head[1] === "##" ? undefined : (head[2] ?? "");
      continue;
    }
    if (heading === undefined) continue;
    const item = /^\s{0,1}[*-]\s+(?:\*\*([^*]+?):?\*\*:?\s*)?(.+)$/.exec(raw);
    if (!item) continue;
    const scope = item[1]?.trim();
    const text = plainLine(item[2] ?? "");
    const sha = /\/commit\/([0-9a-f]{40})\b/i.exec(item[2] ?? "")?.[1]?.toLowerCase();
    if (text) out.push({ heading, text, ...(scope ? { scope } : {}), ...(sha ? { sha } : {}) });
  }
  return out;
}

export const UPKEEP_KINDS = Object.freeze(["syncs", "notices", "chores", "tests", "CI", "docs", "style"] as const);
export type UpkeepKind = (typeof UPKEEP_KINDS)[number];

const UPKEEP_HEADINGS: ReadonlyArray<[RegExp, UpkeepKind]> = Object.freeze([
  [/miscellaneous|\bchores?\b/i, "chores"],
  [/\btests?\b/i, "tests"],
  [/continuous integration|\bci\b/i, "CI"],
  [/documentation|\bdocs\b/i, "docs"],
  [/\bstyles?\b/i, "style"],
]);

export const isBreaking = ({ heading }: ChangelogLine): boolean => /breaking/i.test(heading);

/** The upkeep an entry is, or undefined when it is a code change; an entry core does not know is one. */
export function upkeepKind(line: ChangelogLine, changelog: readonly ChangelogLine[]): UpkeepKind | undefined {
  if (isBreaking(line)) return undefined;
  if (/^deps\b/i.test(line.scope ?? "") || /^bump\b/i.test(line.text)) return undefined;
  if (/^refresh notice\b/i.test(line.text)) return "notices";
  if (/^sync template updates\b|^generate filtered upstream tree$/i.test(line.text)) return "syncs";
  const synced = /^sync upstream changes from ([0-9a-f]{7,40})$/i.exec(line.text)?.[1]?.toLowerCase();
  if (synced) {
    const named = new Set(
      changelog.flatMap(({ sha }) => (sha && sha !== line.sha && sha.startsWith(synced) ? [sha] : [])),
    );
    return named.size === 1 ? "syncs" : undefined;
  }
  return UPKEEP_HEADINGS.find(([heading]) => heading.test(line.heading))?.[1];
}

/** The version a release PR's title proposes. */
export function titleVersion(title: string): string | undefined {
  return /\brelease\s+(?:\S+\s+)?v?(\d+(?:\.\d+){1,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\s*$/i.exec(title)?.[1];
}

/** The services a fleet release's bill names with a version; undefined when the body holds no bill. */
export function billVersions(body: string): Map<string, string> | undefined {
  const rows = [...body.matchAll(/^\|\s*([a-z][a-z0-9-]*)\s*\|\s*v?(\d+(?:\.\d+){2}\S*)\s*\|/gm)];
  return rows.length > 0 ? new Map(rows.map(([, service = "", version = ""]) => [service, version])) : undefined;
}
