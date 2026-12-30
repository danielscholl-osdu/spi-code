// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useEffect, useMemo } from "react";
import { useStore } from "zustand";
import { Icon } from "../components/icons/Icon.js";
import { GITHUB_SETTINGS } from "../threads/ModelPicker.js";
import { AUTO, showModel, startOn, toggleStar, useModelPrefs } from "../threads/model-prefs.js";
import { catalogModels, FUSION_NAME, settingsModels, startChoice } from "../threads/models.js";
import { threadStore } from "../threads/store.js";
import type { ModelOption } from "../threads/types.js";
import { useKeptFocus } from "../threads/useKeptFocus.js";
import "./models-section.css";

function useModels() {
  const catalog = useStore(threadStore, (state) => state.catalog);
  const prefs = useModelPrefs();
  return useMemo(() => {
    const { models } = catalogModels(catalog);
    return { catalog, prefs, ...settingsModels(models, prefs) };
  }, [catalog, prefs]);
}

/** Beside the section's heading: how many models the picker lists and how many the operator hid. */
export function ModelCounts() {
  const { catalog, shown, hidden } = useModels();
  if (!catalog) return null;
  return (
    <span className="models-counts">
      {shown.length} shown · {hidden.length} hidden
    </span>
  );
}

function Unusable({ title, models }: { title: string; models: readonly ModelOption[] }) {
  return models.length === 0 ? null : (
    <section className="models-group" aria-label={title}>
      <div className="models-group-head">
        <h3>{title}</h3>
        <button type="button" onClick={() => void window.spi?.openExternal(GITHUB_SETTINGS)}>
          GitHub settings ↗
        </button>
      </div>
      <ul>
        {models.map(({ id, name }) => (
          <li key={id} className="models-row" data-off="">
            <span>{name}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Models: which of Copilot's models the picker lists, which sit on top, and where a new thread starts. */
export function ModelsSection() {
  const { catalog, prefs, shown, hidden, notEnabled, notKnown } = useModels();
  const failure = useStore(threadStore, (state) => state.catalogFailure);
  const listModels = useStore(threadStore, (state) => state.listModels);
  const { box, keep } = useKeptFocus<HTMLDivElement>();
  useEffect(() => listModels(), [listModels]);
  const start = startChoice(catalog, prefs).model;

  const flip = (id: string, name: string, on: boolean) => (
    <button
      type="button"
      role="switch"
      className="models-switch"
      aria-checked={on}
      aria-label={`Show ${name} in the picker`}
      data-keeps-focus={id}
      onClick={() => {
        keep(id);
        showModel(id, !on);
      }}
    />
  );
  return (
    <div className="models" ref={box}>
      <label className="models-start">
        New threads start on
        <select value={start} onChange={(event) => startOn(event.target.value)}>
          <option value={AUTO}>{FUSION_NAME}</option>
          {!catalog && start !== AUTO && <option value={start}>{start}</option>}
          {shown.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </label>
      {failure !== null ? (
        <p className="models-line" role="status" title={failure}>
          {catalog ? "Couldn't read Copilot's models again" : "Couldn't read Copilot's models"}
          <button type="button" onClick={listModels}>
            Try again
          </button>
        </p>
      ) : (
        !catalog && (
          <p className="models-line" role="status">
            Copilot's models are not read yet
          </p>
        )
      )}
      {shown.length > 0 && (
        <ul aria-label="Shown">
          {shown.map(({ id, name }) => {
            const star = prefs.starred.includes(id);
            return (
              <li key={id} className="models-row">
                <button
                  type="button"
                  className="model-star"
                  aria-label={`Star ${name}`}
                  aria-pressed={star}
                  onClick={() => toggleStar(id)}
                >
                  <Icon name="star" size={15} filled={star} />
                </button>
                <span>{name}</span>
                {flip(id, name, true)}
              </li>
            );
          })}
        </ul>
      )}
      {hidden.length > 0 && (
        <section className="models-group" aria-label="Hidden">
          <div className="models-group-head">
            <h3>Hidden</h3>
          </div>
          <ul>
            {hidden.map(({ id, name }) => (
              <li key={id} className="models-row" data-off="">
                <span>{name}</span>
                {flip(id, name, false)}
              </li>
            ))}
          </ul>
        </section>
      )}
      <Unusable title="Not enabled for this account" models={notEnabled} />
      <Unusable title="Not known whether enabled" models={notKnown} />
    </div>
  );
}
