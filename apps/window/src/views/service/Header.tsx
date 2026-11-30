// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceHome, ServiceView } from "@spi-code/contracts";
import { openEvidence } from "../../app/navigation.js";
import { PaneTitle } from "../../app/title-row.js";
import { Icon } from "../../components/icons/Icon.js";
import { LinkPill } from "../../components/kit/LinkPill.js";
import { PinControl } from "../../components/pin/PinControl.js";
import { AskButton } from "../../threads/AskButton.js";

/** The page of the fork's repository a tab is about; the repository itself for the rest. */
const PAGES: Readonly<Record<string, string>> = {
  pulls: "/pulls",
  issues: "/issues",
  runs: "/actions",
  security: "/security",
};

export function Header({
  id,
  home,
  view,
  tab,
}: {
  id: string;
  home: ServiceHome | undefined;
  view: ServiceView | undefined;
  tab: string;
}) {
  const gaps = view?.gaps ?? [];
  const words = `Not read: ${gaps.map(({ text }) => text).join(", ")}`;
  const upstream = tab === "upstream" ? view?.upstream : undefined;
  const url = upstream ?? (home && `https://github.com/${home.repo}${PAGES[tab] ?? ""}`);
  return (
    <PaneTitle
      end={
        <>
          <span className="today-read service-read">
            {gaps.length > 0 && (
              <button
                type="button"
                className="today-read-gap today-tipped"
                data-tip={words}
                aria-label={`${gaps.length} not read. ${words}. Opens Evidence`}
                onClick={() => openEvidence(gaps[0] && { kind: "gap", id: gaps[0].id })}
              >
                <Icon name="alert" size={14} stroke={2} />
                {gaps.length} not read
              </button>
            )}
            {url && (
              <LinkPill
                link={{ kind: "other", label: upstream ? "GitLab" : "GitHub", url }}
                title={url}
              />
            )}
          </span>
          <PinControl pin={id} name={id} />
          <AskButton scope={id} />
        </>
      }
    >
      <h1 data-place>{id}</h1>
      {home?.released && (
        <span className="service-version" data-version="">
          {home.released}
        </span>
      )}
    </PaneTitle>
  );
}
