// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { Menu } from "@base-ui/react/menu";
import type { AccessMode } from "@spi-code/contracts";
import { useId, useState } from "react";
import { Icon } from "../components/icons/Icon.js";
import { accessLevel, accessLevels } from "./access.js";
import "./access-menu.css";

export interface AccessMenuProps {
  scope: string;
  /** What the operator chose, if anything. */
  mode: AccessMode | undefined;
  /** Absent while the thread is being started, which holds the level. */
  onChange?: ((mode: AccessMode) => void) | undefined;
}

/** The composer's access control: the thread's level, and a menu to change it. */
export function AccessMenu({ scope, mode, onChange }: AccessMenuProps) {
  const levels = accessLevels(scope);
  const current = accessLevel(scope, mode);
  const [previewed, setPreviewed] = useState<AccessMode | null>(null);
  const shown = levels.find((level) => level.mode === previewed) ?? current;
  const described = useId();
  return (
    <Menu.Root orientation="horizontal" onOpenChange={() => setPreviewed(null)}>
      <Menu.Trigger
        className="access-chip"
        aria-label={`Access: ${current.label}`}
        title={current.says}
        disabled={!onChange}
      >
        <Icon name={current.icon} size={15} />
        {current.label}
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner
          className="access-menu-positioner"
          side="bottom"
          align="start"
          sideOffset={8}
          collisionPadding={12}
        >
          <Menu.Popup className="access-menu" aria-label="Access">
            <p className="access-menu-head" aria-hidden="true">
              Access
            </p>
            <Menu.RadioGroup
              className="access-levels"
              aria-label="Access"
              value={current.mode}
              onValueChange={(next: AccessMode) => {
                if (next !== current.mode) onChange?.(next);
              }}
            >
              {levels.map((level) => (
                <Menu.RadioItem
                  key={level.mode}
                  value={level.mode}
                  label={level.label}
                  aria-label={level.label}
                  aria-describedby={`${described}-${level.mode}`}
                  closeOnClick
                  onPointerEnter={() => setPreviewed(level.mode)}
                  onPointerLeave={() => setPreviewed(null)}
                  onFocus={() => setPreviewed(level.mode)}
                  onBlur={() => setPreviewed(null)}
                >
                  <Icon name={level.icon} size={15} />
                </Menu.RadioItem>
              ))}
            </Menu.RadioGroup>
            {levels.map((level) => (
              <span key={level.mode} id={`${described}-${level.mode}`} hidden>
                {level.says}
              </span>
            ))}
            <div className="access-menu-says" aria-hidden="true">
              <b data-chosen={shown.mode === current.mode || undefined}>{shown.label}</b>
              <p>{shown.says}</p>
            </div>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
