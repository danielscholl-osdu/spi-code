// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { MARKER_PATH } from "../../config.js";
import type { SyncedPaths, TemplateSyncEvidence } from "../../facts.js";

/** Every blob of a tree, as "mode sha" by path. */
export type BlobTree = Readonly<Record<string, string>>;

const RESOURCES = ".github/fork-resources";
const WORKFLOWS = ".github/template-workflows/";
const DEPENDABOT = ".github/dependabot.yml";
/** Where Sync Template puts the staged resources it copies as they are. */
const PLACED: Readonly<Record<string, string>> = Object.freeze({
  "copilot-instructions.md": ".github/copilot-instructions.md",
  "copilot-firewall-config.json": ".github/copilot-firewall-config.json",
  "triage.prompt.md": ".github/prompts/triage.prompt.md",
});

const under = (path: string, dir: string) => path.startsWith(`${dir}/`);

/**
 * The paths that keep a pull request from being the whole change its fork should take and nothing else: every
 * blob, content and mode, against osdu-spi's at the commit, at the path Sync Template puts it. Undefined when
 * what the sync would change was not read whole.
 */
export function differsFromTemplate({ base, head, template, synced, sync }: {
  base: BlobTree;
  head: BlobTree;
  template: BlobTree;
  synced: SyncedPaths;
  sync: TemplateSyncEvidence;
}): string[] | undefined {
  const { paths, codeowners, notice, dependabot } = sync;
  if (sync.pathRead !== "complete" || !paths || codeowners === undefined || notice === undefined ||
    dependabot === undefined) return undefined;
  const all = paths.includes(".github/sync-config.json");
  const changed = (path: string) => all || paths.includes(path);
  const changedIn = (dir: string) => all || paths.some((path) => under(path, dir));
  // What each path must hold after the sync; undefined is a file it removes.
  const wanted = new Map<string, string | undefined>();
  for (const dir of synced.dirs) {
    if (dir === RESOURCES || !changedIn(dir)) continue;
    for (const path of Object.keys(base)) if (under(path, dir)) wanted.set(path, undefined);
    for (const [path, blob] of Object.entries(template)) if (under(path, dir)) wanted.set(path, blob);
  }
  for (const path of synced.files) {
    const workflow = path.startsWith(WORKFLOWS);
    const to = workflow ? `.github/workflows/${path.slice(WORKFLOWS.length)}` : path;
    if (template[path] ? changed(path) : !workflow) wanted.set(to, template[path]);
  }
  if (changedIn(RESOURCES)) {
    for (const [path, blob] of Object.entries(template)) {
      if (!under(path, RESOURCES)) continue;
      const name = path.slice(RESOURCES.length + 1);
      const to = name.startsWith("ISSUE_TEMPLATE/") ? `.github/${name}` : PLACED[name];
      if (to) wanted.set(to, blob);
    }
    // A fork without its own directories takes this file as it is; one with them has it rendered.
    const plain = template[`${RESOURCES}/dependabot.yml`];
    if (plain && (head[DEPENDABOT] === plain || changed(`${RESOURCES}/dependabot.yml`))) wanted.set(DEPENDABOT, plain);
  }
  // A file rendered for this fork is not osdu-spi's own, so nothing here proves it.
  const differs = new Set([
    ...(codeowners ? [".github/CODEOWNERS"] : []),
    ...(notice ? ["NOTICE-OSDU-SPI"] : []),
    ...(dependabot ? [DEPENDABOT] : []),
  ]);
  for (const path of new Set([MARKER_PATH, ...wanted.keys(), ...Object.keys(base), ...Object.keys(head)])) {
    if (path === MARKER_PATH ? !head[path] : head[path] !== (wanted.has(path) ? wanted.get(path) : base[path]))
      differs.add(path);
  }
  return [...differs].sort();
}
