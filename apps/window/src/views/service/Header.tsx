// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceHome, ServiceView } from "@spi-code/contracts";
import { openEvidence } from "../../app/navigation.js";
import { PaneTitle } from "../../app/title-row.js";
import { Icon } from "../../components/icons/Icon.js";
import { PinControl } from "../../components/pin/PinControl.js";
import { RepositoryMenu } from "../../components/repository/RepositoryMenu.js";

export function Header({
  id,
  home,
  view,
}: {
  id: string;
  home: ServiceHome | undefined;
  view: ServiceView | undefined;
}) {
  const gaps = view?.gaps ?? [];
  const words = `Not read: ${gaps.map(({ text }) => text).join(", ")}`;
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
          </span>
          <PinControl pin={id} name={id} />
        </>
      }
    >
      <h1 data-place>
        <RepositoryMenu name={id} repo={home?.repo} upstream={view?.upstream} />
      </h1>
      {home?.released && (
        <span className="service-version" data-version="">
          {home.released}
        </span>
      )}
    </PaneTitle>
  );
}
