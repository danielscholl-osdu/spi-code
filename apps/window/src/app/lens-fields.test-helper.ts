// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import { plainTitle } from "../text.js";
import { timedText } from "../time.js";

export type LensField = {
  lens: "Flow" | "Repositories";
  pointer: string;
  value: string;
  home: string;
  selector: string;
  attribute?: string;
  contains?: boolean;
  blank?: boolean;
  exempt?: string;
};

/** The service home (spicode-mw0.6) retired the service page's Upstream sync Detail. */
export const RETIRED_SYNC_DETAIL =
  "spicode-mw0.6: the service page's Upstream sync Detail is retired; the fork's flow stations carry its sync, and its Upstream tab (spicode-mw0.7) what is queued";
/** The service home (spicode-mw0.6) retired the service page's Repository part. */
export const RETIRED_SERVICE_REPOSITORY =
  "spicode-mw0.6: the service page's Repository part is retired; a fork's open pull requests, issues and alerts move to its tabs (spicode-mw0.7, spicode-mw0.8)";

/** Stack (spicode-fs6m.25) retired osdu-spi-stack's counts line. */
export const RETIRED_STACK_COUNTS =
  "spicode-fs6m.25: Stack draws no repository counts line; osdu-spi-stack's pull requests and issues are rows of its one table";

/** Template's one rollout (spicode-0dp0.5) retired its Details fold. */
export const RETIRED_TEMPLATE_DETAILS =
  "spicode-0dp0.5: Template's Details fold is retired (design/spi-code-template.md, What goes); the fleet facts are the Forks tab's and osdu-spi's own work is the osdu-spi table's (T16)";

/** The service home (spicode-mw0.6) retired the service page's reading and Attention part. */
export const RETIRED_SERVICE_READING =
  "spicode-mw0.6: the service page's reading and Attention part are retired; the fork's Overview lists its rows from its home in Today's words, and Today keeps the item's member";

/** The rendered fields, not transport ids, links, sort keys or styling metadata. */
export function lensFields({ briefing }: ViewSnapshot): LensField[] {
  const rows: LensField[] = [];
  const add = (
    lens: LensField["lens"],
    pointer: string,
    value: string | number,
    home: string,
    selector: string,
    extra: Partial<LensField> = {},
  ) => {
    rows.push({
      lens,
      pointer,
      value: timedText(String(value), { hint: false }),
      home,
      selector,
      ...extra,
    });
  };
  const at = (pointer: string) => `[data-pointer="${pointer}"]`;
  const flow = briefing.flow;
  flow.rows.forEach((row, index) => {
    const pointer = `/briefing/flow/rows/${index}`;
    const home = `Service ${row.fork} · Upstream sync Detail`;
    const fields = [
      ["fork", row.fork],
      ...(row.tag ? [["tag", row.tag]] : []),
      ["behind", row.behind],
      ["carries", row.carries],
      ["ready/text", row.ready.text],
      ["plan/text", row.plan.text],
      ...row.line.map((cell, index) => [`line/${index}/text`, cell.text]),
      ["next/text", row.next.text],
      ...row.detail.lines.map((value, index) => [`detail/lines/${index}`, value]),
    ];
    fields.forEach(([key, value], fieldIndex) => {
      if (key === undefined || value === undefined) throw new Error("Missing Flow field");
      add(
        "Flow",
        `${pointer}/${key}`,
        value,
        home,
        `.popover-fields > div:nth-child(${fieldIndex + 1}) dd`,
        { blank: value === "·", exempt: RETIRED_SYNC_DETAIL },
      );
    });
    add("Flow", `${pointer}/detail/title`, row.detail.title || row.fork, home, ".popover h3", {
      exempt: RETIRED_SYNC_DETAIL,
    });
  });
  const repositories = briefing.repositories;
  add(
    "Repositories",
    "/briefing/repositories/headline",
    repositories.headline,
    "Template · Details",
    at("/briefing/repositories/headline"),
    { exempt: RETIRED_TEMPLATE_DETAILS },
  );
  repositories.facts.forEach((fact, index) => {
    const pointer = `/briefing/repositories/facts/${index}`;
    const extra = { exempt: RETIRED_TEMPLATE_DETAILS };
    for (const [key, selector] of [
      ["label", "dt"],
      ["figure", "strong"],
      ["sub", "dd > span"],
    ] as const)
      add(
        "Repositories",
        `${pointer}/${key}`,
        fact[key],
        "Template · Details",
        `${at(pointer)} ${selector}`,
        extra,
      );
  });
  repositories.rows.forEach((repo, index) => {
    const pointer = `/briefing/repositories/rows/${index}`;
    const home =
      repo.name === "osdu-spi"
        ? "Template · Details"
        : repo.name === "osdu-spi-stack"
          ? "Environment · Stack repository"
          : `Service ${repo.name} · Repository`;
    const retired =
      repo.name === "osdu-spi"
        ? { exempt: RETIRED_TEMPLATE_DETAILS }
        : repo.name === "osdu-spi-stack"
          ? {}
          : { exempt: RETIRED_SERVICE_REPOSITORY };
    const stack = repo.name === "osdu-spi-stack";
    add(
      "Repositories",
      `${pointer}/name`,
      repo.name,
      stack ? "Environment" : home,
      stack ? ".env-repository-name" : `${at(`${pointer}/cells`)} h3`,
      { contains: true, ...retired },
    );
    add(
      "Repositories",
      `${pointer}/group`,
      repo.group === "program" ? "Program" : "Forks",
      home,
      `${at(`${pointer}/cells`)} h3`,
      {
        contains: true,
        ...(stack
          ? { exempt: "The Stack page's facts line names the repository, not its group" }
          : retired),
      },
    );
    const title =
      repo.name === "osdu-spi"
        ? ".template-repo-title"
        : repo.name === "osdu-spi-stack"
          ? at(`${pointer}/title`)
          : `[data-section="repository"] summary .service-section-count`;
    add("Repositories", `${pointer}/title`, plainTitle(repo.title), home, title, retired);
    for (const [key, cell] of Object.entries(repo.cells)) {
      const unread = ["?", "not read yet"].includes(cell.text);
      const extra = retired.exempt
        ? retired
        : stack
          ? { exempt: RETIRED_STACK_COUNTS }
          : unread
            ? { exempt: "Unread figure: draws nothing" }
            : {};
      const cellAt = at(`${pointer}/cells/${key}`);
      add(
        "Repositories",
        `${pointer}/cells/${key}/text`,
        cell.text,
        home,
        `${cellAt} dd > span:first-child`,
        extra,
      );
      if (cell.rest)
        add(
          "Repositories",
          `${pointer}/cells/${key}/rest`,
          cell.rest,
          home,
          `${cellAt} dd > span:nth-child(2)`,
          extra,
        );
    }
  });
  return rows;
}
