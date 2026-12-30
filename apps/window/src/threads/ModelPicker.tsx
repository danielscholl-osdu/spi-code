// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { Popover } from "@base-ui/react/popover";
import type { FusionTiers } from "@spi-code/contracts";
import { useEffect, useRef, useState } from "react";
import { ariaShortcut, matchesShortcut, shortcutLabel } from "../app/shortcuts.js";
import { Icon } from "../components/icons/Icon.js";
import { openModelSettings } from "../settings/readiness.js";
import { AUTO, toggleStar, useModelPrefs } from "./model-prefs.js";
import "./model-picker.css";
import {
  choiceOf,
  effortWords,
  FUSION_NAME,
  FUSION_START,
  modelName,
  pickerModels,
  usable,
} from "./models.js";
import type { CopilotAccount, ModelChoice, ModelOption } from "./types.js";
import { useKeptFocus } from "./useKeptFocus.js";

export const GITHUB_SETTINGS = "https://github.com/settings/copilot";
const SHORTCUTS = 9;

export interface ModelPickerProps {
  models: readonly ModelOption[];
  fusionTiers?: FusionTiers | undefined;
  choice: ModelChoice;
  account?: CopilotAccount | undefined;
  onChoose(choice: ModelChoice): void;
  /** Reads Copilot's models again, which the picker asks for each time it opens. */
  onRefresh?: (() => void) | undefined;
  onOpenLink?: ((url: string) => void) | undefined;
}

/** The composer's model control: the thread's model and level, and the picker it opens (CP-09). */
export function ModelPicker(props: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const fusion = props.choice.model === AUTO;
  const name = fusion ? FUSION_NAME : modelName(props.models, props.choice.model);
  const levelId = fusion ? props.choice.fusionTier : props.choice.effort;
  const level = levelId ? effortWords(levelId) : "";
  const search = useRef<HTMLInputElement>(null);
  const chip = useRef<HTMLButtonElement>(null);
  const [side, setSide] = useState<"top" | "bottom">("top");
  const toggle = (next: boolean) => {
    const at = chip.current?.getBoundingClientRect();
    if (next && at) setSide(at.top >= window.innerHeight - at.bottom ? "top" : "bottom");
    setOpen(next);
  };
  return (
    <Popover.Root open={open} onOpenChange={toggle}>
      <Popover.Trigger
        ref={chip}
        className="model-chip"
        aria-label={`Model: ${level ? `${name}${fusion ? " " : " · "}${level}` : name}`}
      >
        {name}
        {level && <span className="model-chip-level">{level}</span>}
        <Icon name="chevD" size={12} className="model-chip-open" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner
          className="model-picker-positioner"
          side={side}
          align="end"
          sideOffset={8}
          collisionPadding={12}
          collisionAvoidance={{ side: "none", align: "shift", fallbackAxisSide: "none" }}
        >
          <Popover.Popup className="model-picker" aria-label="Choose a model" initialFocus={search}>
            <Picker {...props} search={search} onClose={() => setOpen(false)} />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function Picker({
  models,
  fusionTiers,
  choice,
  account,
  search,
  onChoose,
  onClose,
  onRefresh,
  onOpenLink,
}: ModelPickerProps & { search: React.RefObject<HTMLInputElement | null>; onClose(): void }) {
  const prefs = useModelPrefs();
  const [query, setQuery] = useState("");
  const { box, keep } = useKeptFocus<HTMLDivElement>();
  const refresh = useRef(onRefresh);
  useEffect(() => refresh.current?.(), []);

  const sought = query.trim().toLowerCase();
  const matches = ({ name }: { name: string }) => name.toLowerCase().includes(sought);
  const groups = pickerModels(models, prefs, choice.model);
  const starred = groups.starred.filter(matches);
  const rest = groups.rest.filter(matches);
  const unusable = groups.unusable.filter(matches);
  const auto = matches({ name: FUSION_NAME });
  const numbered = [...(auto ? [null] : []), ...starred].slice(0, SHORTCUTS);
  const chosen = models.find(({ id }) => id === choice.model);
  const levels = chosen?.reasoningEfforts ?? [];
  const fusionLevels = fusionTiers?.filter(({ visible }) => visible) ?? [];

  /** Leaves the picker open while the model still has a level to choose. */
  const choose = (model: ModelOption | null, done = false) => {
    const id = model?.id ?? AUTO;
    if (id !== choice.model) onChoose(model ? choiceOf(model) : FUSION_START);
    if (done || !(model ? model.reasoningEfforts?.length : fusionLevels.length)) onClose();
  };

  const pressed = useRef<(event: KeyboardEvent) => void>(() => {});
  pressed.current = (event) => {
    const at = numbered.findIndex((_, index) => matchesShortcut(event, String(index + 1)));
    if (at < 0) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) choose(numbered[at] ?? null, true);
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => pressed.current(event);
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const row = (model: ModelOption | null) => {
    const id = model?.id ?? AUTO;
    const name = model?.name ?? FUSION_NAME;
    const on = id === choice.model;
    const star = model !== null && prefs.starred.includes(id);
    const at = numbered.indexOf(model);
    return (
      <li key={id} className="model-picker-row" data-on={on || undefined}>
        <button
          type="button"
          className="model-picker-name"
          aria-pressed={on}
          aria-keyshortcuts={at < 0 ? undefined : ariaShortcut(String(at + 1))}
          onClick={() => choose(model)}
        >
          <span>{name}</span>
          {on && <Icon name="tick" size={14} stroke={2.25} className="model-picker-tick" />}
          {model?.multiplier !== undefined && (
            <small className="model-picker-cost" title="Premium requests each message uses">
              {model.multiplier}×
            </small>
          )}
        </button>
        {model && (
          <button
            type="button"
            className="model-star"
            aria-label={`Star ${name}`}
            aria-pressed={star}
            data-keeps-focus={id}
            onClick={() => {
              keep(id);
              toggleStar(id);
            }}
          >
            <Icon name="star" size={15} filled={star} />
          </button>
        )}
        {at >= 0 && <kbd>{shortcutLabel(String(at + 1))}</kbd>}
      </li>
    );
  };

  return (
    <>
      <div className="model-picker-panes">
        <div className="model-picker-models" ref={box}>
          <input
            ref={search}
            type="search"
            aria-label="Search models"
            placeholder="Search models…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <div className="model-picker-list">
            {(auto || starred.length > 0) && (
              <ul aria-label="Copilot Fusion and starred models">
                {auto && row(null)}
                {starred.map(row)}
              </ul>
            )}
            {rest.length > 0 && <ul aria-label="Models">{rest.map(row)}</ul>}
            {unusable.length > 0 && (
              <div className="model-picker-unusable">
                <ul aria-label="Models you can't choose">
                  {unusable.map((model) => (
                    <li key={model.id} data-on={model.id === choice.model || undefined}>
                      <button
                        type="button"
                        className="model-picker-name"
                        aria-pressed={model.id === choice.model}
                        disabled
                      >
                        {model.name}
                        {model.policy === "not known"
                          ? " · not known whether enabled"
                          : " · not enabled for this account"}
                      </button>
                    </li>
                  ))}
                </ul>
                <button
                  type="button"
                  className="model-link"
                  onClick={() => onOpenLink?.(GITHUB_SETTINGS)}
                >
                  GitHub settings ↗
                </button>
              </div>
            )}
            {!auto && starred.length + rest.length + unusable.length === 0 && (
              <p className="model-picker-line">No model matches. Hidden models are in Settings.</p>
            )}
            {models.length === 0 && sought === "" && (
              <p className="model-picker-line">Copilot's models are not read yet.</p>
            )}
          </div>
        </div>
        <div className="model-picker-levels">
          <p className="model-picker-head">{choice.model === AUTO ? "Level" : "Reasoning"}</p>
          {choice.model === AUTO ? (
            fusionLevels.length ? (
              <ul aria-label="Fusion levels">
                {fusionLevels.map(({ tier, enabled }) => (
                  <li key={tier}>
                    <button
                      type="button"
                      className="model-picker-name"
                      aria-pressed={choice.fusionTier === tier}
                      disabled={!enabled}
                      onClick={() => {
                        onChoose({ model: AUTO, fusionTier: tier });
                        onClose();
                      }}
                    >
                      <span>{effortWords(tier)}</span>
                      {choice.fusionTier === tier && (
                        <Icon name="tick" size={14} stroke={2.25} className="model-picker-tick" />
                      )}
                      {tier === "high" && enabled && <small>Default</small>}
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="model-picker-line">Copilot lists no Fusion levels.</p>
            )
          ) : !chosen ? (
            <p className="model-picker-line">Not known for this model.</p>
          ) : levels.length === 0 ? (
            <p className="model-picker-line">Copilot lists no levels for this model.</p>
          ) : (
            <ul aria-label="Reasoning">
              {levels.map((effort) => (
                <li key={effort}>
                  <button
                    type="button"
                    className="model-picker-name"
                    aria-pressed={choice.effort === effort}
                    disabled={!usable(chosen)}
                    onClick={() => {
                      onChoose({ model: chosen.id, effort });
                      onClose();
                    }}
                  >
                    <span>{effortWords(effort)}</span>
                    {choice.effort === effort && (
                      <Icon name="tick" size={14} stroke={2.25} className="model-picker-tick" />
                    )}
                    {effort === chosen.defaultReasoningEffort && <small>Default</small>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <footer className="model-picker-foot">
        <button
          type="button"
          className="model-link"
          onClick={() => {
            onClose();
            openModelSettings();
          }}
        >
          Choose models…
        </button>
        <span title={account && `Copilot account ${account.login}`}>
          {account?.usedPercent === undefined
            ? "Usage unavailable"
            : `${account.usedPercent}% of premium requests used`}
        </span>
      </footer>
    </>
  );
}
