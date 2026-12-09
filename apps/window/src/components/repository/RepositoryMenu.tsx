// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { Menu } from "@base-ui/react/menu";
import { createContext, type ReactNode, type Ref, useContext, useRef } from "react";
import { ariaShiftShortcut, shiftShortcutLabel } from "../../app/shortcuts.js";
import { Icon, type IconName } from "../icons/Icon.js";
import { type RepositoryLinkId, repositoryTargets } from "./targets.js";
import "../pin/pin-menu.css";
import "./repository-menu.css";

const ICONS: Readonly<Record<RepositoryLinkId, IconName>> = {
  code: "code",
  pulls: "pr",
  issues: "circleDot",
  actions: "circlePlay",
  security: "shield",
  upstream: "branch",
};

/** Marks a choice that opens something which takes focus, so closing leaves focus with it. */
const HandsFocus = createContext<() => void>(() => {});

export type RepositoryMenuProps = {
  /** The repository's name, the trigger's words. */
  name: string;
  /** owner/name as core read it; without it the name is plain text with no menu. */
  repo: string | undefined;
  /** The fork's upstream project on GitLab, when core read it. */
  upstream?: string | undefined;
  /** Drawn after the name, such as a tone dot. */
  mark?: ReactNode;
  /** The trigger's own class, beside the shared one. */
  className?: string | undefined;
  title?: string | undefined;
  triggerRef?: Ref<HTMLButtonElement> | undefined;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  /** Facts drawn after the links, under a divider. */
  children?: ReactNode;
};

/** A line in the facts block that opens its own popover in place of the menu. */
export function RepositoryMenuLine({
  className,
  onOpen,
  children,
  ...data
}: {
  className?: string;
  onOpen(): void;
  children: ReactNode;
  [data: `data-${string}`]: string | undefined;
}) {
  const handsFocus = useContext(HandsFocus);
  return (
    <Menu.Item
      {...data}
      className={className}
      onClick={() => {
        handsFocus();
        onOpen();
      }}
    >
      {children}
    </Menu.Item>
  );
}

/** The repository's name; it opens the repository's menu: its GitHub pages, its upstream and its clone URL. */
export function RepositoryMenu({
  name,
  repo,
  upstream,
  mark,
  className,
  title,
  triggerRef,
  open,
  onOpenChange,
  children,
}: RepositoryMenuProps) {
  const handed = useRef(false);
  const targets = repositoryTargets(repo, upstream);
  const classes = ["repo-menu-name", className].filter(Boolean).join(" ");
  if (!targets)
    return (
      <span className={classes} title={title}>
        {name}
        {mark}
      </span>
    );
  const item = (id: RepositoryLinkId, label: string, url: string) => (
    <Menu.Item
      key={id}
      className="pin-menu-item repo-menu-item"
      data-repository-link={id}
      aria-keyshortcuts={id === "code" ? ariaShiftShortcut("g") : undefined}
      onClick={() => void window.spi?.openExternal(url)}
    >
      <Icon name={ICONS[id]} size={15} />
      {label}
      {id === "code" && <kbd className="repo-menu-key">{shiftShortcutLabel("g")}</kbd>}
      <Icon name="external" size={13} className="repo-menu-external" />
    </Menu.Item>
  );
  return (
    <Menu.Root
      {...(open === undefined ? {} : { open })}
      onOpenChange={(next) => onOpenChange?.(next)}
    >
      <Menu.Trigger ref={triggerRef} className={`${classes} repo-menu-trigger`} title={title}>
        {name}
        {mark}
        <Icon name="chevD" size={14} stroke={2.2} className="repo-menu-chevron" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner
          className="repo-menu-positioner"
          side="bottom"
          align="start"
          sideOffset={4}
        >
          <Menu.Popup
            className="pin-menu repo-menu"
            aria-label={targets.repo}
            data-repository-menu={targets.repo}
            finalFocus={() => {
              const back = !handed.current;
              handed.current = false;
              return back;
            }}
          >
            <div className="repo-menu-head">{targets.repo}</div>
            <Menu.Group>
              <Menu.GroupLabel className="repo-menu-label">GitHub</Menu.GroupLabel>
              {targets.github.map(({ id, label, url }) => item(id, label, url))}
            </Menu.Group>
            {targets.upstream && (
              <Menu.Group>
                <Menu.GroupLabel className="repo-menu-label">Upstream</Menu.GroupLabel>
                {item("upstream", targets.upstream.label, targets.upstream.url)}
              </Menu.Group>
            )}
            <Menu.Separator className="repo-menu-separator" />
            <Menu.Item
              className="pin-menu-item repo-menu-item"
              data-repository-link="clone"
              onClick={() => void window.spi?.writeClipboard?.(targets.clone)}
            >
              <Icon name="copy" size={15} />
              Copy clone URL
            </Menu.Item>
            {children && (
              <>
                <Menu.Separator className="repo-menu-separator" />
                <HandsFocus.Provider value={() => (handed.current = true)}>
                  <div className="repo-menu-facts">{children}</div>
                </HandsFocus.Provider>
              </>
            )}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
