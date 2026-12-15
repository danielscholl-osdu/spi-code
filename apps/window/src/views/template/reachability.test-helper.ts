// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import type { Exemption, Home, Reach, Selector } from "../../app/reachability.test-helper.js";

const quote = (value: string) => JSON.stringify(value);
const TABLE_ONLY =
  "spicode-0dp0.5: a fork's gates draw as its checks and review icons, each named on hover and to a screen reader (T17), or as its row tag";

/** The Template tab's status line, track, move card, What the forks take and forks, and osdu-spi runs not read whole. */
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
  const base = `/briefing/places/${index}/visual`;
  const { projection, runs } = visual;
  if (projection) {
    const p = `${base}/projection`;
    const stages = projection.stages ?? [];
    const row = (service: string) => `.rollout-row[data-fork=${quote(service)}]`;
    const held = (stage: string) => stages.filter((entry) => entry.stage === stage);
    const shared = (stage: string) => {
      const [first, ...rest] = held(stage);
      return first?.note && rest.every(({ note }) => note === first.note) ? first.note : undefined;
    };
    const section = (stage: string) => projection.sections?.find((entry) => entry.stage === stage);
    stages.forEach(({ service, stage, note }, at) => {
      const pointer = `${p}/stages/${at}`;
      if (stage === "Current") {
        const segment = '.rollout-seg[data-stage="Current"]';
        add(`${pointer}/service`, service, segment, { attribute: "aria-label", contains: true });
        add(`${pointer}/stage`, stage, segment, { attribute: "data-stage" });
        if (note === "green on main")
          add(`${pointer}/note`, note, segment, { attribute: "title", contains: true });
        else if (note)
          add(`${pointer}/note`, note, "", {
            exempt:
              "spicode-i1fq: the track's Current segment tallies this note in its short words (T15)",
          });
        return;
      }
      add(`${pointer}/service`, service, `${row(service)} .rollout-fork`);
      add(`${pointer}/stage`, stage, row(service), { attribute: "data-stage" });
      if (!note) return;
      const own = section(stage)?.note;
      const tagged = projection.rows?.find((entry) => entry.service === service)?.tag;
      if (note === shared(stage) && (own === undefined || own === note))
        add(`${pointer}/note`, note, `[data-stage=${quote(stage)}] > [data-head]`, {
          contains: true,
        });
      else if (note !== shared(stage) && !tagged && stage !== "Not read")
        add(`${pointer}/note`, note, `${row(service)} .rollout-tag`);
      else
        add(`${pointer}/note`, note, "", {
          exempt:
            "spicode-0dp0.5: the section's own note, the row's tag or Not read's Evidence link stands in this note's place (T8)",
        });
    });
    projection.gates?.forEach(({ service, gates }, at) => {
      const stage = stages.find((entry) => entry.service === service)?.stage;
      const drawn = stage !== undefined && stage !== "Current";
      if (drawn) add(`${p}/gates/${at}/service`, service, row(service), { attribute: "data-fork" });
      else add(`${p}/gates/${at}/service`, service, "", { exempt: TABLE_ONLY });
      gates.forEach((gate, n) => {
        add(`${p}/gates/${at}/gates/${n}`, gate, "", { exempt: TABLE_ONLY });
      });
    });
    const { move } = projection;
    if (move) {
      const card = ".rollout-move";
      add(`${p}/move/next`, move.next, card, { attribute: "data-next" });
      add(`${p}/move/headline`, move.headline, `${card} h3`);
      if (move.line) add(`${p}/move/line`, move.line, `${card} p`);
      else
        add(`${p}/move/line`, move.line, "", {
          exempt: "spicode-0dp0.5: a move with no line draws its headline alone",
        });
      const moving = (element: Element) =>
        [...element.querySelectorAll("[data-move]")]
          .map((segment) => segment.getAttribute("title") ?? "")
          .join(" ");
      move.forks.forEach((fork, n) => {
        if (stages.some((entry) => entry.service === fork))
          add(`${p}/move/forks/${n}`, fork, ".rollout-track", { read: moving, contains: true });
        else
          add(`${p}/move/forks/${n}`, fork, "", {
            exempt: "spicode-0dp0.5: the track marks the segments that hold the move's forks",
          });
      });
      for (const [key, value] of [
        ["count", move.count],
        ["atLeast", move.atLeast],
        ...(move.status
          ? [
              ["status/n", move.status.n],
              ["status/word", move.status.word],
              ...(move.status.atLeast !== undefined
                ? [["status/atLeast", move.status.atLeast]]
                : []),
            ]
          : []),
      ] as const)
        add(`${p}/move/${key}`, value, "", {
          exempt:
            "spicode-0dp0.5: the move card's headline carries its count and word; the count's own status is Today's",
        });
      move.links?.forEach((link, n) => {
        const pill = `${card} a.kit-link[href=${quote(link.url)}]`;
        add(`${p}/move/links/${n}/url`, link.url, pill, { attribute: "href" });
        add(`${p}/move/links/${n}/label`, link.label, pill, {
          exempt: "spicode-0dp0.5: a link pill names its kind and number, its label is its hover",
        });
        if (link.kind)
          add(`${p}/move/links/${n}/kind`, link.kind, pill, { attribute: "data-kind" });
      });
    }
    const { status, head, target, lanes, nextSync, changes } = projection;
    if (status) {
      add(`${p}/status/state`, status.state, ".rollout-status", { attribute: "data-state" });
      if (status.since)
        add(`${p}/status/since`, status.since, "", {
          exempt: "spicode-0dp0.5: the state's start draws as its length from now, or since a day",
        });
      if (status.last)
        add(`${p}/status/last`, status.last, ".rollout-length", { attribute: "title" });
    }
    if (head) {
      add(`${p}/head/sha`, head.sha, ".template-version", { attribute: "title" });
      if (head.tag) add(`${p}/head/tag`, head.tag, ".template-version", { contains: true });
      if (head.ahead)
        add(`${p}/head/ahead`, `main +${head.ahead}`, ".template-version", { contains: true });
      else if (head.ahead === 0)
        add(`${p}/head/ahead`, head.ahead, "", {
          exempt: "spicode-0dp0.5: main at its tag adds nothing to the tag",
        });
    }
    const fact = (name: string) => `.rollout-fact[data-fact="${name}"]`;
    if (target) {
      add(`${p}/target/sha`, target.sha.slice(0, 7), fact("target"), {
        attribute: "title",
        contains: true,
        partial: { tail: target.sha.slice(7), reason: "the target's hover shows its short SHA" },
      });
      add(`${p}/target/label`, target.label, fact("target"), {
        attribute: "aria-label",
        contains: true,
      });
      if (target.at)
        add(`${p}/target/at`, target.at, "", {
          exempt:
            "spicode-0dp0.5: the target names its commit; when it landed is What the forks take's",
        });
    }
    if (lanes) {
      const lane = { attribute: "aria-label", contains: true } as const;
      add(`${p}/lanes/borrows`, lanes.borrows, "", {
        exempt: "spicode-0dp0.5: a rollout that borrows no lane reads no lanes, nothing deploys",
      });
      if (lanes.borrows) {
        add(`${p}/lanes/busy`, lanes.busy, fact("lanes"), lane);
        if (lanes.cap !== null) add(`${p}/lanes/cap`, lanes.cap, fact("lanes"), lane);
      } else
        for (const key of ["busy", "cap"] as const)
          add(`${p}/lanes/${key}`, lanes[key], "", {
            exempt: "spicode-0dp0.5: with no lane borrowed the fact reads no lanes",
          });
    }
    if (nextSync) {
      const sync = fact("sync");
      add(`${p}/nextSync/reason`, nextSync.reason, sync, { attribute: "title" });
      if (nextSync.hot) add(`${p}/nextSync/hot`, "true", sync, { attribute: "data-hot" });
      else
        add(`${p}/nextSync/hot`, false, "", {
          exempt: "spicode-0dp0.5: only a hot next sync marks its fact",
        });
      if (nextSync.at)
        add(`${p}/nextSync/at`, nextSync.at, "", {
          exempt: "spicode-0dp0.5: the next sync draws as its day and clock",
        });
      const later =
        "spicode-0dp0.5: the fact names when and why; which forks it opens shows as the rows' waves";
      add(`${p}/nextSync/opens`, nextSync.opens, "", { exempt: later });
      nextSync.forks.forEach((entry, at) => {
        for (const [key, value] of Object.entries(entry))
          add(`${p}/nextSync/forks/${at}/${key}`, value, "", { exempt: later });
      });
    }
    changes?.forEach((change, at) => {
      const pointer = `${p}/changes/${at}`;
      const line: Selector = (root) => root.querySelectorAll(".rollout-change")[at];
      if (change.sha)
        add(`${pointer}/sha`, change.sha, line, {
          attribute: "data-sha",
        });
      const inside =
        (selector: string): Selector =>
        (root) =>
          root.querySelectorAll(".rollout-change")[at]?.querySelector(selector);
      add(`${pointer}/step`, change.step, inside(".rollout-step"));
      add(`${pointer}/title`, change.title, inside(".rollout-change-title"), { contains: true });
      if (change.pr) {
        add(`${pointer}/pr/number`, `#${change.pr.number}`, inside(".rollout-change-title a"));
        add(`${pointer}/pr/url`, change.pr.url, inside(".rollout-change-title a"), {
          attribute: "href",
        });
      }
      if (change.target !== undefined)
        add(`${pointer}/target`, change.target, line, {
          read: (element) => String(element.querySelector(".rollout-step .rollout-mark") !== null),
        });
      if (change.more) add(`${pointer}/more`, change.more, inside(".rollout-change-title small"));
      change.reaches.forEach((reach, n) => {
        const span = inside(`.rollout-reaches > span:nth-child(${n + 1})`);
        add(`${pointer}/reaches/${n}/text`, reach.text, span);
        add(`${pointer}/reaches/${n}/tone`, reach.tone, span, { attribute: "data-tone" });
      });
    });
    projection.sections?.forEach((entry, at) => {
      const pointer = `${p}/sections/${at}`;
      const drawn = entry.stage !== "Current" && held(entry.stage).length > 0;
      const header = `.rollout-forks [data-stage=${quote(entry.stage)}] > [data-head]`;
      if (!drawn) {
        for (const [key, value] of Object.entries(entry))
          add(`${pointer}/${key}`, value, "", {
            exempt:
              "spicode-0dp0.5: a section draws only when it holds forks; Current has none, its segment tallies its notes",
          });
        return;
      }
      add(
        `${pointer}/stage`,
        entry.stage,
        `.rollout-forks section[data-stage=${quote(entry.stage)}]`,
        {
          attribute: "data-stage",
        },
      );
      add(`${pointer}/note`, entry.note, `${header} .rollout-section-note`);
      if (entry.held !== undefined)
        add(`${pointer}/held`, entry.held, header, {
          read: (element) => String(element.querySelector(".rollout-mark") !== null),
        });
    });
    projection.rows?.forEach((entry, at) => {
      const pointer = `${p}/rows/${at}`;
      const stage = stages.find(({ service }) => service === entry.service)?.stage;
      const drawn = stage !== undefined && stage !== "Current";
      const hidden = {
        exempt:
          "spicode-0dp0.5: Current forks draw only on the track's Current segment and Not read shows its Evidence link",
      };
      add(`${pointer}/service`, entry.service, drawn ? row(entry.service) : "", {
        ...(drawn ? { attribute: "data-fork" } : hidden),
      });
      if (entry.tag) {
        const tagged = drawn && stage !== "Not read";
        const tag = `${row(entry.service)} .rollout-tag`;
        add(`${pointer}/tag/text`, entry.tag.text, tagged ? tag : "", tagged ? {} : hidden);
        add(
          `${pointer}/tag/reason`,
          entry.tag.reason,
          tagged ? tag : "",
          tagged ? { attribute: "title" } : hidden,
        );
        add(`${pointer}/tag/off`, entry.tag.off, tagged ? tag : "", {
          ...(tagged ? { read: (element) => String(element.hasAttribute("data-off")) } : hidden),
        });
      }
      if (entry.wave) {
        const wave = `${row(entry.service)} .rollout-wave`;
        add(`${pointer}/wave/n`, entry.wave.n, drawn ? wave : "", drawn ? {} : hidden);
        if (entry.wave.after)
          add(
            `${pointer}/wave/after`,
            entry.wave.after,
            drawn ? wave : "",
            drawn ? { attribute: "aria-label" } : hidden,
          );
      }
    });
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
      "spicode-0dp0.5: the ladder, fork positions and batch line are retired (design/spi-code-template.md, What goes); stages, the move card and What the forks take replace them",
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
