// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import type { Home, Reach, Selector } from "../../app/reachability.test-helper.js";

/** Every field of the next release on the tab itself; the cut's versions open with its panel, and the fold with Show PRs. */
export function nextReleaseCases(snapshot: ViewSnapshot, home: Home): Reach[] {
  const { next } = snapshot.releases;
  if (!next) return [];
  const cases: Reach[] = [];
  const add = (path: string, value: string | undefined, selector: Selector, attribute?: string) => {
    if (value === undefined) return;
    cases.push({
      pointer: `/releases/next/${path}`,
      value,
      home,
      selector: typeof selector === "string" ? `.releases ${selector}` : selector,
      ...(attribute ? { attribute } : {}),
    });
  };
  const { last } = next;
  add("last/title", last.title, ".next-last h2");
  add("last/detail", last.detail, ".next-last .next-muted");
  add("last/notes", last.notes, `.next-last a[href="${last.notes}"]`, "href");
  add("last/bill", last.bill, `.next-last a[href="${last.bill}"]`, "href");
  add("last/since", last.since, ".next-since");
  add("count", next.count, ".next-head .next-muted");
  next.unread.forEach((text, i) => {
    add(`unread/${i}`, text, (root) => root.querySelectorAll(".releases .next-unread")[i]);
  });
  add("empty", next.empty, ".next-empty");
  next.groups.forEach((group, g) => {
    const section = `[data-group="${group.id}"]`;
    add(`groups/${g}/id`, group.id, section, "data-group");
    add(`groups/${g}/title`, group.title, section, "aria-label");
    add(`groups/${g}/sentence`, group.sentence, `${section} .next-fold-said`);
    add(`groups/${g}/waits`, group.waits, `${section} .next-fold-waits`);
    if (group.sentence !== undefined) return;
    group.rows.forEach((row, r) => {
      const path = `groups/${g}/rows/${r}`;
      const at = `[data-pointer="/releases/next/${path}"]`;
      add(`${path}/name`, row.name, `${at} .next-name`);
      add(`${path}/note`, row.note, `${at} .next-note`);
      row.changes.forEach(({ text }, c) => {
        const nth = c + 1 + (row.note ? 1 : 0);
        add(`${path}/changes/${c}/text`, text, `${at} td:nth-child(2) > div:nth-child(${nth})`);
      });
      add(`${path}/next`, row.next, `${at} .next-version`);
      add(`${path}/pr/url`, row.pr.url, `${at} .kit-link`, "href");
      add(`${path}/gate/text`, row.gate?.text, `${at} .next-gate`);
      add(`${path}/gate/tone`, row.gate?.tone, `${at} .next-gate`, "data-tone");
      add(`${path}/several`, row.several, `${at} .next-gate:last-child`);
    });
  });
  return cases;
}
