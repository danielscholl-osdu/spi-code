// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { Dialog } from "@base-ui/react/dialog";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import type { Appearance } from "../app/appearance.js";
import { useCovers } from "../app/covered.js";
import { navigate } from "../app/navigation.js";
import { type PaletteChoice, setPalette, usePalette } from "../app/palette-choice.js";
import { Icon } from "../components/icons/Icon.js";
import { watchStore } from "../store/watch.js";
import { readModelPrefs } from "../threads/model-prefs.js";
import Setup from "../views/setup/index.js";
import { AboutSection } from "./AboutSection.js";
import { ModelsSection } from "./ModelsSection.js";
import { type ModelVisit, openVisit } from "./model-visit.js";
import { type ReadinessDot, readinessCount, readinessCountLabel } from "./readiness.js";
import "./settings.css";

export type SettingsSection = "general" | "models";
const TABS: readonly { id: SettingsSection; label: string }[] = [
  { id: "general", label: "General" },
  { id: "models", label: "Models" },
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

/** The header's count of tools that need the operator, amber, or red once one has failed. */
function Chip({
  count,
  still,
  onClick,
}: {
  count: { tone: ReadinessDot; count: number };
  still?: boolean;
  onClick?: (() => void) | undefined;
}) {
  const content = (
    <>
      <Icon name={count.tone === "failure" ? "circleX" : "alert"} size={14} />
      {readinessCountLabel(count.count, still)}
    </>
  );
  return onClick ? (
    <button type="button" className="settings-chip" data-tone={count.tone} onClick={onClick}>
      {content}
    </button>
  ) : (
    <span className="settings-chip" data-tone={count.tone} role="status">
      {content}
    </span>
  );
}

/** A window in miniature in one palette and shade; System draws light with dark across a diagonal. */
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
          <span className="settings-mini-side" />
          <span className="settings-mini-body">
            <b />
            <em />
          </span>
        </span>
      ))}
    </span>
  );
}

/** A palette's three tones, lightest first. */
function Swatch({ palette }: { palette: PaletteChoice }) {
  return (
    <span className="settings-mini settings-swatch" data-palette={palette} aria-hidden>
      <i />
      <i />
      <i />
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
      <span className="settings-choice-label">{label}</span>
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
    <section className="settings-appearance" aria-labelledby="settings-appearance">
      <h2 className="settings-heading" id="settings-appearance">
        Appearance
      </h2>
      <div className="settings-card">
        <div className="settings-setting">
          <div className="settings-setting-text">
            <span id="settings-theme">Theme</span>
            <span>Light, dark, or follow your system.</span>
          </div>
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
        </div>
        <div className="settings-setting">
          <div className="settings-setting-text">
            <span id="settings-palette">Palette</span>
            <span>Warm paper tones or plain greys.</span>
          </div>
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
                <Swatch palette={id} />
              </Choice>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

/**
 * Settings (PS-08, Setup): a dialog over the current place with two tabs, General and Models, on
 * the tab its opener chose. Escape or the close button closes it and focus returns to where it was.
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
  const setup = useStore(watchStore, (state) => state.setup);
  const signin = useStore(watchStore, (state) => state.signin);
  const signinOutcome = useStore(watchStore, (state) => state.signinOutcome);
  const signinRequest = useStore(watchStore, (state) => state.signinRequest);
  const count = readinessCount({ setup, signin, signinOutcome, signinRequest });
  const [awaitingWatch, setAwaitingWatch] = useState(false);
  useEffect(() => {
    if (!open) setAwaitingWatch(false);
    else if (setup && !setup.watchReady) setAwaitingWatch(true);
  }, [open, setup]);
  // Models' list is settled once per opening, so the visit starts when the dialog opens.
  const [visit, setVisit] = useState<ModelVisit | null>(null);
  const [opened, setOpened] = useState(false);
  if (open !== opened) {
    setOpened(open);
    setVisit(open ? openVisit(readModelPrefs()) : null);
  }
  const changeOpen = (next: boolean) => {
    if (!next && awaitingWatch && setup?.watchReady) navigate({ kind: "today" });
    onOpenChange(next);
  };
  const popup = useRef<HTMLDivElement>(null);
  const current = TABS.find(({ id }) => id === section) ?? TABS[0];
  const watchReady = !!setup?.watchReady && awaitingWatch;
  return (
    <Dialog.Root open={open} onOpenChange={changeOpen}>
      <Dialog.Portal>
        <Dialog.Backdrop className="settings-backdrop" />
        <Dialog.Popup
          ref={popup}
          className="settings"
          initialFocus={() =>
            popup.current?.querySelector<HTMLElement>(".settings-tabs [aria-selected=true]") ?? true
          }
        >
          <header className="settings-header">
            <Dialog.Title className="settings-title">Settings</Dialog.Title>
            <div className="settings-tabs" role="tablist" aria-label="Settings sections">
              {TABS.map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  id={`settings-tab-${id}`}
                  className="settings-tab"
                  data-section={id}
                  aria-selected={id === section}
                  aria-controls="settings-panel"
                  tabIndex={id === section ? 0 : -1}
                  onClick={() => setSection(id)}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                    const next = TABS.find(({ id: other }) => other !== section);
                    if (!next) return;
                    setSection(next.id);
                    popup.current?.querySelector<HTMLElement>(`#settings-tab-${next.id}`)?.focus();
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
            <span className="settings-spacer" />
            {count && (
              <Chip
                count={count}
                still={watchReady}
                onClick={section === "models" ? () => setSection("general") : undefined}
              />
            )}
            {watchReady && (
              <span className="settings-chip settings-ready">
                <span className="settings-ready-dot" aria-hidden />
                <span className="settings-ready-words" role="status">
                  Watch is ready
                </span>
                <button type="button" onClick={() => changeOpen(false)}>
                  Go to Today
                </button>
              </span>
            )}
            <Dialog.Close className="settings-close" aria-label="Close settings">
              <Icon name="x" size={16} />
            </Dialog.Close>
          </header>
          <section
            className="settings-body"
            id="settings-panel"
            role="tabpanel"
            aria-labelledby={`settings-tab-${current?.id}`}
            data-settings-section={section}
          >
            <div className="settings-content">
              {section === "models" ? (
                <ModelsSection
                  visit={visit ?? openVisit(readModelPrefs())}
                  onVisit={setVisit}
                  onGeneral={() => setSection("general")}
                />
              ) : (
                <>
                  <Setup />
                  <AppearanceSection theme={theme} onTheme={onTheme} />
                  <AboutSection />
                </>
              )}
            </div>
          </section>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
