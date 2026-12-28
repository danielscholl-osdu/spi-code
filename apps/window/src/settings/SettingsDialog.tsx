// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { Dialog } from "@base-ui/react/dialog";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import type { Appearance } from "../app/appearance.js";
import { useCovers } from "../app/covered.js";
import { navigate } from "../app/navigation.js";
import { type PaletteChoice, setPalette, usePalette } from "../app/palette-choice.js";
import { Icon, type IconName } from "../components/icons/Icon.js";
import { useMediaQuery } from "../components/sidebar/ui-sidebar.js";
import { openFreshness } from "../components/sweep/reveal.js";
import { watchStore } from "../store/watch.js";
import Setup from "../views/setup/index.js";
import { AboutSection } from "./AboutSection.js";
import { ModelCounts, ModelsSection } from "./ModelsSection.js";
import { type ReadinessDot, readinessCount, readinessCountLabel, watchNeeds } from "./readiness.js";
import { SweepSection } from "./SweepSection.js";
import "./settings.css";

/** Below this window width the section nav folds into a picker in the dialog header. */
export const SETTINGS_PICKER_MEDIA_QUERY = "(max-width: 759px)";

export type SettingsSection = "readiness" | "models" | "sweep" | "appearance" | "about";
const SECTIONS: readonly { id: SettingsSection; label: string; icon: IconName }[] = [
  { id: "readiness", label: "Readiness", icon: "shieldCheck" },
  { id: "models", label: "Models", icon: "bot" },
  { id: "sweep", label: "Sweep", icon: "refresh" },
  { id: "appearance", label: "Appearance", icon: "palette" },
  { id: "about", label: "About", icon: "info" },
];
const THEMES: readonly { id: Appearance; label: string }[] = [
  { id: "system", label: "System" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];

const PALETTES: readonly { id: PaletteChoice; label: string }[] = [
  { id: "warm", label: "Warm" },
  { id: "neutral", label: "Neutral" },
];

/** The Readiness count: an alert icon and the number of tools that need the operator. */
function Count({ count }: { count: { tone: ReadinessDot; count: number } | null }) {
  return count ? (
    <span
      className="settings-count"
      data-tone={count.tone}
      role="img"
      aria-label={readinessCountLabel(count.count)}
    >
      <Icon name="alert" size={12} />
      {count.count}
    </span>
  ) : null;
}

/** A window in miniature, drawn in one palette and shade, or split light and dark. */
function Mini({
  palette,
  shades,
}: {
  palette: PaletteChoice;
  shades: readonly ("light" | "dark")[];
}) {
  return (
    <span className="settings-mini" aria-hidden>
      {shades.map((shade) => (
        <span key={shade} className="settings-mini-pane" data-palette={palette} data-shade={shade}>
          <span className="settings-mini-side">
            <i />
            <i />
            <i />
          </span>
          <span className="settings-mini-body">
            <b />
            <i />
            <i />
            <em />
          </span>
        </span>
      ))}
    </span>
  );
}

function Choice({
  name,
  value,
  label,
  checked,
  onChange,
  children,
}: {
  name: string;
  value: string;
  label: string;
  checked: boolean;
  onChange(): void;
  children: ReactNode;
}) {
  return (
    <label className="settings-choice">
      <input type="radio" name={name} value={value} checked={checked} onChange={onChange} />
      {children}
      <span className="settings-choice-label">
        {label}
        {checked && <Icon name="check" size={16} className="settings-choice-check" />}
      </span>
    </label>
  );
}

function AppearanceSection({
  theme,
  onTheme,
}: {
  theme: Appearance | undefined;
  onTheme(theme: Appearance): void;
}) {
  const palette = usePalette();
  return (
    <>
      <section className="settings-block" aria-labelledby="settings-theme">
        <h2 className="settings-block-title" id="settings-theme">
          Theme
        </h2>
        <div className="settings-choices" role="radiogroup" aria-labelledby="settings-theme">
          {THEMES.map(({ id, label }) => (
            <Choice
              key={id}
              name="settings-theme"
              value={id}
              label={label}
              checked={theme === id}
              onChange={() => onTheme(id)}
            >
              <Mini palette={palette} shades={id === "system" ? ["light", "dark"] : [id]} />
            </Choice>
          ))}
        </div>
      </section>
      <section className="settings-block" aria-labelledby="settings-palette">
        <h2 className="settings-block-title" id="settings-palette">
          Palette
        </h2>
        <div className="settings-choices" role="radiogroup" aria-labelledby="settings-palette">
          {PALETTES.map(({ id, label }) => (
            <Choice
              key={id}
              name="settings-palette"
              value={id}
              label={label}
              checked={palette === id}
              onChange={() => setPalette(id)}
            >
              <Mini palette={id} shades={["light", "dark"]} />
            </Choice>
          ))}
        </div>
      </section>
    </>
  );
}

/**
 * Settings (PS-08, Setup): a dialog over the current place with Readiness, Models, Sweep,
 * Appearance and About, on the section its opener chose. Escape or the close button closes it and focus returns
 * to where it was.
 */
export function SettingsDialog({
  open,
  onOpenChange,
  section,
  onSection: setSection,
  theme,
  onTheme,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  section: SettingsSection;
  onSection(section: SettingsSection): void;
  theme: Appearance | undefined;
  onTheme(theme: Appearance): void;
}) {
  useCovers(open);
  const picker = useMediaQuery(SETTINGS_PICKER_MEDIA_QUERY);
  const setup = useStore(watchStore, (state) => state.setup);
  const count = readinessCount(setup);
  const [awaitingWatch, setAwaitingWatch] = useState(false);
  useEffect(() => {
    if (!open) setAwaitingWatch(false);
    else if (setup && !setup.watchReady) setAwaitingWatch(true);
  }, [open, setup]);
  const changeOpen = (next: boolean) => {
    if (!next && awaitingWatch && setup?.watchReady) navigate({ kind: "today" });
    onOpenChange(next);
  };
  const popup = useRef<HTMLDivElement>(null);
  const current = SECTIONS.find(({ id }) => id === section) ?? SECTIONS[0];
  return (
    <Dialog.Root open={open} onOpenChange={changeOpen}>
      <Dialog.Portal>
        <Dialog.Backdrop className="settings-backdrop" />
        <Dialog.Popup
          ref={popup}
          className="settings"
          data-layout={picker ? "picker" : "nav"}
          initialFocus={() =>
            popup.current?.querySelector<HTMLElement>(
              picker ? ".settings-picker select" : ".settings-nav [aria-current]",
            ) ?? true
          }
        >
          {!picker && (
            <nav className="settings-nav" aria-label="Settings sections">
              <Dialog.Title className="settings-title">Settings</Dialog.Title>
              {SECTIONS.map(({ id, label, icon }) => (
                <button
                  key={id}
                  type="button"
                  className="settings-nav-item"
                  data-section={id}
                  aria-current={id === section ? "page" : undefined}
                  onClick={() => setSection(id)}
                >
                  <Icon name={icon} size={16} className="settings-nav-icon" />
                  <span className="settings-nav-label">{label}</span>
                  {id === "readiness" && <Count count={count} />}
                </button>
              ))}
            </nav>
          )}
          <div className="settings-main">
            <header className="settings-header">
              {picker ? (
                <>
                  <Dialog.Title className="visually-hidden">Settings</Dialog.Title>
                  <span className="settings-picker">
                    <select
                      aria-label="Settings section"
                      value={section}
                      onChange={(event) => {
                        const next = SECTIONS.find(({ id }) => id === event.target.value);
                        if (next) setSection(next.id);
                      }}
                    >
                      {SECTIONS.map(({ id, label }) => (
                        <option key={id} value={id}>
                          {label}
                        </option>
                      ))}
                    </select>
                    {count && section === "readiness" && <Count count={count} />}
                    {count && section !== "readiness" && (
                      <button
                        type="button"
                        className="settings-count-open"
                        onClick={() => setSection("readiness")}
                      >
                        Readiness
                        <Count count={count} />
                      </button>
                    )}
                  </span>
                </>
              ) : (
                <h2 className="settings-heading">{current?.label}</h2>
              )}
              <span className="settings-spacer" />
              {section === "models" && <ModelCounts />}
              <Dialog.Close className="settings-close" aria-label="Close settings">
                <Icon name="x" size={16} />
              </Dialog.Close>
            </header>
            <section
              className="settings-body"
              aria-label={current?.label}
              data-settings-section={section}
            >
              <div className="settings-content">
                {section === "readiness" ? (
                  <>
                    {setup && (!setup.watchReady || awaitingWatch) && (
                      <div
                        className="settings-readiness-banner"
                        data-readiness={setup.watchReady ? "ready" : "attention"}
                      >
                        <Icon name={setup.watchReady ? "check" : "alert"} size={16} />
                        <span role="status">
                          {setup.watchReady ? "Watch is ready" : watchNeeds(setup)}
                        </span>
                        {setup.watchReady && (
                          <button type="button" onClick={() => changeOpen(false)}>
                            Go to Today
                          </button>
                        )}
                      </div>
                    )}
                    <Setup />
                  </>
                ) : section === "models" ? (
                  <ModelsSection />
                ) : section === "sweep" ? (
                  <SweepSection
                    onViewSweep={() => {
                      changeOpen(false);
                      openFreshness(watchStore.getState().snapshot);
                    }}
                    onOpenReadiness={() => setSection("readiness")}
                  />
                ) : section === "about" ? (
                  <AboutSection />
                ) : (
                  <AppearanceSection theme={theme} onTheme={onTheme} />
                )}
              </div>
            </section>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
