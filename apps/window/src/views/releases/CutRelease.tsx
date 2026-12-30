// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { Popover } from "@base-ui/react/popover";
import type { CutRow, NextRelease } from "@spi-code/contracts";
import { type ReactNode, useState } from "react";
import { Icon } from "../../components/icons/Icon.js";

type Cut = "release" | "milestone";

function Choice({
  value,
  cut,
  onCut,
  title,
  children,
}: {
  value: Cut;
  cut: Cut;
  onCut(cut: Cut): void;
  title: string;
  children: ReactNode;
}) {
  return (
    <label className="cut-choice">
      <input
        type="radio"
        name="cut"
        value={value}
        checked={cut === value}
        onChange={() => onCut(value)}
      />
      <span>
        <strong>{title}</strong>
        <small>{children}</small>
      </span>
    </label>
  );
}

function Versions({ rows }: { rows: readonly CutRow[] }) {
  return (
    <ul className="cut-versions">
      {rows.map(({ repo, name, now, next, gate }) => (
        <li key={repo}>
          <span>
            {name}
            {gate && (
              <small className="next-gate" data-tone={gate.tone}>
                {gate.text}
              </small>
            )}
          </span>
          <span>
            {now} <span aria-hidden="true">→</span>
            <span className="visually-hidden"> to </span> <strong>{next}</strong>
          </span>
        </li>
      ))}
    </ul>
  );
}

/** What a cut would set. Its last button stays disabled until the app can cut one. */
export function CutRelease({ next }: { next: NextRelease }) {
  const [cut, setCut] = useState<Cut>("release");
  const { release, milestone } = next;
  return (
    <Popover.Root onOpenChange={(open) => open && setCut("release")}>
      <Popover.Trigger className="cut-open">
        <Icon name="tag" size={15} />
        Cut a release
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner
          className="cut-positioner"
          side="bottom"
          align="end"
          sideOffset={8}
          collisionPadding={12}
        >
          <Popover.Popup className="cut-panel" aria-label="Cut a release">
            <div className="cut-choices" role="radiogroup" aria-label="What to cut">
              <Choice value="release" cut={cut} onCut={setCut} title="Release">
                Merges each open release PR. A repo without one is skipped.
              </Choice>
              <Choice value="milestone" cut={cut} onCut={setCut} title={milestone.title}>
                Everything moves to the next major together.
              </Choice>
            </div>
            {cut === "milestone" && <p className="cut-note">{milestone.note}</p>}
            {cut === "release" && release.length === 0 ? (
              <p className="next-muted">{next.empty ?? "Release PRs not read."}</p>
            ) : (
              <Versions rows={cut === "release" ? release : milestone.rows} />
            )}
            <div className="cut-foot">
              <span className="next-muted" id="cut-why">
                Not in the app yet
              </span>
              <button type="button" disabled aria-describedby="cut-why">
                {cut === "release" ? "Cut release" : `Cut ${milestone.title.toLowerCase()}`}
              </button>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
