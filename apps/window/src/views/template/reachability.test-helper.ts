// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import type { Exemption, Home, Reach, Selector } from "../../app/reachability.test-helper.js";
import { plainTitle } from "../../text.js";

const quote = (value: string) => JSON.stringify(value);
const RETIRED =
  "spicode-btoz: the stage track, move card, What the forks take and the forks table are retired (design/spi-code-template.md, T19 to T24); the Timeline and Next move draw core's timeline and todo";
const PILL = "spicode-btoz: a link pill names its kind and number, its label is its hover";

/** The Template tab's name line, Timeline and Next move, and osdu-spi runs not read whole. */
export function templateTabCases(snapshot: ViewSnapshot, home: Home): Reach[] {
  const places = snapshot.briefing.places ?? [];
  const index = places.findIndex(({ place }) => place === "engineering");
  const visual = places[index]?.visual;
  if (visual?.kind !== "rollout") return [];
  const cases: Reach[] = [];
  const add = (
    pointer: string,
    value: unknown,
    selector: Selector,
    extra: Partial<Reach> = {},
    where = home,
  ) => {
    cases.push({ pointer, value: String(value), home: where, selector, ...extra });
  };
  const exemptAll = (pointer: string, value: unknown, exempt: string) => {
    if (Array.isArray(value))
      for (const [at, entry] of value.entries()) exemptAll(`${pointer}/${at}`, entry, exempt);
    else if (value !== null && typeof value === "object")
      for (const [key, entry] of Object.entries(value))
        exemptAll(`${pointer}/${key}`, entry, exempt);
    else if (value !== undefined) add(pointer, value, "", { exempt });
  };
  const link = (
    pointer: string,
    held: { label: string; url: string; kind?: string | undefined } | undefined,
    pill: string,
    where = home,
    label = false,
  ) => {
    if (!held) return;
    add(`${pointer}/url`, held.url, pill, { attribute: "href" }, where);
    if (held.kind) add(`${pointer}/kind`, held.kind, pill, { attribute: "data-kind" }, where);
    if (label) add(`${pointer}/label`, held.label, pill, { contains: true }, where);
    else add(`${pointer}/label`, held.label, pill, { exempt: PILL }, where);
  };
  const base = `/briefing/places/${index}/visual`;
  const { projection, runs } = visual;
  if (projection) {
    const p = `${base}/projection`;
    for (const key of [
      "stages",
      "gates",
      "move",
      "target",
      "lanes",
      "changes",
      "sections",
      "rows",
    ] as const)
      exemptAll(`${p}/${key}`, projection[key], RETIRED);
    exemptAll(
      `${p}/progress`,
      projection.progress,
      "spicode-svy.40: the rollout's sidebar row words its progress, and done takes the row away",
    );
    const { status, head, nextSync, timeline, todo } = projection;
    if (status) {
      add(`${p}/status/state`, status.state, ".template-state", { attribute: "data-state" });
      const card = { attribute: "dateTime" } as const;
      if (status.started)
        add(`${p}/status/started`, status.started, ".template-state-card time", card);
      if (status.since && status.state === "current")
        add(`${p}/status/since`, status.since, ".template-state-card time", card);
      else if (status.since && status.since !== status.started)
        add(`${p}/status/since`, status.since, "", {
          exempt:
            "spicode-btoz: the name line says when the rollout started or finished; when it stopped or was held shows on the rows",
        });
      else if (status.since)
        add(`${p}/status/since`, status.since, ".template-state-card time", card);
      if (status.last)
        add(`${p}/status/last`, status.last, "", {
          exempt:
            "spicode-btoz: the name line says Rolling out or Current and when it began; what moved it last shows as the rows and groups",
        });
    }
    if (head) {
      add(`${p}/head/sha`, head.sha, ".template-version", { attribute: "title" });
      if (head.label) add(`${p}/head/label`, head.label, ".template-version");
      if (head.tag) add(`${p}/head/tag`, head.tag, ".template-version", { contains: true });
      if (head.ahead !== undefined)
        add(`${p}/head/ahead`, head.ahead, "", {
          exempt:
            "spicode-btoz: main past its tag adds its commit to the version, not a count of commits",
        });
    }
    if (nextSync) {
      const chip = ".template-next .template-sync";
      const shown = !!nextSync.at && !!todo && (todo.rows.length > 0 || !!todo.idle);
      const hidden = {
        exempt: "spicode-btoz: the Next sync chip sits on Next move, and only with a time to show",
      };
      add(`${p}/nextSync/reason`, nextSync.reason, shown ? chip : "", {
        ...(shown ? { attribute: "title" } : hidden),
      });
      if (shown && nextSync.hot) add(`${p}/nextSync/hot`, "true", chip, { attribute: "data-hot" });
      else
        add(`${p}/nextSync/hot`, nextSync.hot, "", {
          exempt: "spicode-btoz: only a hot next sync marks its chip",
        });
      if (nextSync.at)
        add(`${p}/nextSync/at`, nextSync.at, "", {
          exempt: "spicode-btoz: the next sync draws as its day and clock",
        });
      const later =
        "spicode-btoz: the chip names when and why; which forks it opens shows on their rows";
      add(`${p}/nextSync/opens`, nextSync.opens, "", { exempt: later });
      exemptAll(`${p}/nextSync/forks`, nextSync.forks, later);
    }
    timeline?.nodes.forEach((node, at) => {
      const pointer = `${p}/timeline/nodes/${at}`;
      const li = `.tl-node[data-at="${at}"]`;
      add(`${pointer}/kind`, node.kind, li, { attribute: "data-kind" });
      if (node.kind === "fold")
        add(`${pointer}/label`, node.label, `${li} .tl-dot`, { attribute: "title" });
      else add(`${pointer}/label`, node.label, `${li} .tl-label`, { contains: true });
      if (node.tag && (node.kind === "latest" || node.tag === node.label))
        add(`${pointer}/tag`, node.tag, `${li} .tl-label`, { contains: true });
      else if (node.tag)
        add(`${pointer}/tag`, node.tag, "", {
          exempt: "spicode-btoz: only latest badges its tag; a release node's label is its tag",
        });
      node.items.forEach((item, n) => {
        const line = `${li} .tl-rail .tl-item:nth-child(${n + 1})`;
        add(`${pointer}/items/${n}/title`, plainTitle(item.title), `${line} .tl-item-title`);
        if (item.sha) add(`${pointer}/items/${n}/sha`, item.sha, line, { attribute: "data-sha" });
        if (item.pr) {
          add(`${pointer}/items/${n}/pr/number`, `PR #${item.pr.number}`, `${line} a.kit-link`, {
            contains: true,
          });
          add(`${pointer}/items/${n}/pr/url`, item.pr.url, `${line} a.kit-link`, {
            attribute: "href",
          });
        }
        if (item.tag) add(`${pointer}/items/${n}/tag`, item.tag, `${line} .tl-item-tag`);
      });
      node.groups.forEach((group, g) => {
        const hover = `${li} .tl-groups > .tl-hover:nth-child(${g + 1})`;
        add(`${pointer}/groups/${g}/tone`, group.tone, `${hover} > button`, {
          attribute: "data-tone",
        });
        add(`${pointer}/groups/${g}/label`, group.label, `${hover} > button`);
        group.forks.forEach((fork, f) => {
          const line = `${hover} .tl-fork:nth-child(${f + 1})`;
          const held = `${pointer}/groups/${g}/forks/${f}`;
          add(`${held}/service`, fork.service, `${line} .tl-fork-name`);
          add(`${held}/sha`, fork.sha, `${line} code`);
          link(`${held}/link`, fork.link, `${line} a.kit-link`);
        });
      });
    });
    if (timeline?.unread)
      add(`${p}/timeline/unread`, timeline.unread, ".tl-notread .tl-hover > button");
    timeline?.notRead.forEach(({ service, reason }, at) => {
      const line = `.tl-notread .tl-fork:nth-child(${at + 1})`;
      add(`${p}/timeline/notRead/${at}/service`, service, `${line} .tl-fork-name`);
      add(`${p}/timeline/notRead/${at}/reason`, reason, `${line} .tl-fork-reason`);
    });
    todo?.rows.forEach((row, at) => {
      const pointer = `${p}/todo/rows/${at}`;
      const tr = `.template-next .todo-row[data-row="${at}"]`;
      add(`${pointer}/kind`, row.kind, tr, { attribute: "data-kind" });
      add(`${pointer}/tone`, row.tone, tr, { attribute: "data-tone" });
      add(`${pointer}/name`, row.name, `${tr} .todo-name`, { contains: true });
      if (row.verb) add(`${pointer}/verb`, row.verb, `${tr} .todo-verb`, { contains: true });
      if (row.version) add(`${pointer}/version`, row.version, `${tr} > td:nth-child(2) code`);
      link(`${pointer}/link`, row.link, `${tr} .todo-link a.kit-link`);
      if (row.links) add(`${pointer}/links`, row.links, `${tr} .todo-count`);
      add(`${pointer}/status`, plainTitle(row.status), `${tr} .todo-status`, { contains: true });
      if (row.lead) {
        add(`${pointer}/lead/words`, plainTitle(row.lead.words), `${tr} .todo-lead`);
        add(`${pointer}/lead/tone`, row.lead.tone, `${tr} .todo-lead`, { attribute: "data-tone" });
      }
      if (row.hover) add(`${pointer}/hover`, row.hover, tr, { attribute: "title" });
      if (row.since)
        add(`${pointer}/since`, row.since, `${tr} .todo-status time[title]`, {
          attribute: "dateTime",
        });
      if (row.opens)
        add(`${pointer}/opens`, row.opens, `${tr} .todo-status time:not([title])`, {
          attribute: "dateTime",
        });
      const drawn = row.kind === "group";
      const opened: Home = {
        ...home,
        name: `${home.name} · Next move row ${at}`,
        step: `${tr} button.todo-group`,
      };
      row.members?.forEach((member, n) => {
        const held = `${pointer}/members/${n}`;
        if (!drawn) {
          exemptAll(held, member, "spicode-btoz: only a group row opens to its members");
          return;
        }
        const line = `.template-next .todo-row--member[data-member=${quote(member.service)}]`;
        add(`${held}/service`, member.service, line, { attribute: "data-member" }, opened);
        if (member.version) add(`${held}/version`, member.version, `${line} code`, {}, opened);
        link(`${held}/link`, member.link, `${line} a.kit-link`, opened);
        if (member.note)
          add(`${held}/note`, plainTitle(member.note), `${line} .todo-status`, {}, opened);
      });
    });
    if (todo?.idle) {
      const pointer = `${p}/todo/idle`;
      const { idle } = todo;
      if (todo.rows.length > 0)
        exemptAll(
          pointer,
          idle,
          "spicode-btoz: Next move says its idle words only with no row open",
        );
      else {
        add(`${pointer}/title`, plainTitle(idle.title), ".todo-idle h3");
        if (idle.note) add(`${pointer}/note`, plainTitle(idle.note), ".todo-idle p");
        link(`${pointer}/link`, idle.link, ".todo-idle a.kit-link", home, true);
      }
    }
  }
  if (runs?.state === "not-read" || runs?.state === "partial")
    add(`${base}/runs/state`, runs.state, '.template-own [data-own="runs"]', {
      attribute: "data-state",
    });
  return cases;
}

const engineering = (
  _value: unknown,
  { pointer, snapshot }: { pointer: string; snapshot: Pick<ViewSnapshot, "briefing"> },
) => snapshot.briefing.places?.[Number(pointer.split("/")[3])]?.place === "engineering";

/** What the Template tab leaves undrawn of core's projection, each with its reason. */
export const TEMPLATE_TAB_EXEMPTIONS: Readonly<Record<string, Exemption>> = {
  "template-tab-retired-ladder": {
    patterns: [
      ...["service", "stage", "behind", "adopted", "prTarget", "detail", "nextBatch"].map(
        (field) => `/briefing/places/#/visual/projection/forks/#/${field}`,
      ),
      ...["adopted", "behind", "services/#"].map(
        (field) => `/briefing/places/#/visual/projection/groups/#/${field}`,
      ),
      ...[
        "state",
        "verb",
        "label",
        "count",
        "targets/#",
        "excludedUnread",
        "unreadTargets",
        "reason",
      ].map((field) => `/briefing/places/#/visual/projection/batch/${field}`),
    ],
    reason:
      "spicode-0dp0.5: the ladder, fork positions and batch line are retired (design/spi-code-template.md, What goes); the Timeline and Next move replace them",
    when: engineering,
    pending: true,
  },
  "template-tab-runs-in-actions": {
    patterns: [
      "/briefing/places/#/visual/runs/state",
      ...["id", "workflow", "title", "status", "result", "at", "url"].map(
        (field) => `/briefing/places/#/visual/runs/rows/#/${field}`,
      ),
    ],
    reason:
      "spicode-0dp0.12 (T16): osdu-spi's runs are in the repository menu's Actions; only a list not read whole draws a Backlog line",
    when: (value, leaf) =>
      engineering(value, leaf) &&
      (leaf.pointer.includes("/rows/") || value === "read" || value === "empty"),
    pending: true,
  },
  "template-tab-runs-read": {
    patterns: [
      ...[
        "source",
        "object",
        "observedAt",
        "completeness/kind",
        "completeness/reason",
        "completeness/read",
        "completeness/total",
        "failure",
        "retainedFrom",
        "inferred",
        "area",
      ].map((field) => `/briefing/places/#/visual/runs/read/${field}`),
    ],
    reason:
      "spicode-fs6m.7: the runs line says partial or not read from its state; the read record behind it is Evidence's",
    when: engineering,
    pending: true,
  },
};
