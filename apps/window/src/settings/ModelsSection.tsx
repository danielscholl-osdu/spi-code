// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type ReactNode, useEffect, useMemo } from "react";
import { useStore } from "zustand";
import { Icon } from "../components/icons/Icon.js";
import { watchStore } from "../store/watch.js";
import { GITHUB_SETTINGS } from "../threads/ModelPicker.js";
import { AUTO, startOn, useModelPrefs } from "../threads/model-prefs.js";
import {
  catalogModels,
  FUSION_NAME,
  settingsModels,
  startChoice,
  usable,
} from "../threads/models.js";
import { threadStore } from "../threads/store.js";
import type { ModelOption } from "../threads/types.js";
import { useKeptFocus } from "../threads/useKeptFocus.js";
import { clockTime } from "../time.js";
import {
  type ModelVisit,
  offersShowHidden,
  starModel,
  switchModel,
  visitList,
} from "./model-visit.js";
import "./models-section.css";

const MAKERS: Readonly<Record<string, string>> = {
  claude: "Anthropic",
  gpt: "OpenAI",
  o: "OpenAI",
  gemini: "Google",
  grok: "xAI",
  mai: "Microsoft",
};

export function makerOf(name: string): string {
  const word = /^[a-z]+/i.exec(name)?.[0] ?? "";
  return (
    MAKERS[word.toLowerCase()] ?? (word ? word.charAt(0).toUpperCase() + word.slice(1) : "Other")
  );
}

/** Models in their order, one group per maker in the order makers first appear. */
function byMaker(models: readonly ModelOption[]) {
  const groups = new Map<string, ModelOption[]>();
  for (const model of models) {
    const maker = makerOf(model.name);
    groups.set(maker, [...(groups.get(maker) ?? []), model]);
  }
  return [...groups];
}

const names = (models: readonly ModelOption[]) =>
  new Intl.ListFormat("en", { type: "conjunction" }).format(models.map(({ name }) => name));

/** "today, 08:12" for a time today, otherwise the clock time with its date. */
function readAt(at: number, now = Date.now()) {
  const time = clockTime(at, { now, hint: false });
  return time.includes(" ") ? time : `today, ${time}`;
}

function Footnote({ text }: { text: string }) {
  return (
    <p className="models-foot">
      {text} ·{" "}
      <button type="button" onClick={() => void window.spi?.openExternal(GITHUB_SETTINGS)}>
        GitHub settings ↗
      </button>
    </p>
  );
}

/** Models: which of Copilot's models the picker lists, which sit on top, and where a new thread starts. */
export function ModelsSection({
  visit,
  onVisit,
  onGeneral,
}: {
  visit: ModelVisit;
  onVisit(visit: ModelVisit): void;
  onGeneral(): void;
}) {
  const catalog = useStore(threadStore, (state) => state.catalog);
  const catalogAt = useStore(threadStore, (state) => state.catalogAt);
  const failure = useStore(threadStore, (state) => state.catalogFailure);
  const listModels = useStore(threadStore, (state) => state.listModels);
  const copilot = useStore(watchStore, (state) =>
    state.setup?.tools.find(({ tool }) => tool === "copilot"),
  );
  const prefs = useModelPrefs();
  const { box, keep } = useKeptFocus<HTMLDivElement>();
  useEffect(() => listModels(), [listModels]);
  const { shown, own, listed, notEnabled, notKnown } = useMemo(() => {
    const { models } = catalogModels(catalog);
    const groups = settingsModels(models, prefs);
    const own = models.filter((model) => usable(model));
    return { ...groups, own, listed: visitList(own, prefs, visit) };
  }, [catalog, prefs, visit]);
  const start = startChoice(catalog, prefs).model;
  const notSetUp = !catalog && !!copilot && copilot.state !== "ready";

  const select = notSetUp ? (
    <select id="models-start" disabled value="">
      <option value="">Set up Copilot first</option>
    </select>
  ) : (
    <select
      id="models-start"
      value={start}
      disabled={!catalog}
      title={start === AUTO ? FUSION_NAME : (shown.find(({ id }) => id === start)?.name ?? start)}
      onChange={(event) => startOn(event.target.value)}
    >
      <option value={AUTO}>{FUSION_NAME}</option>
      {!catalog && start !== AUTO && <option value={start}>{start}</option>}
      {shown.map(({ id, name }) => (
        <option key={id} value={id}>
          {name}
        </option>
      ))}
    </select>
  );

  let body: ReactNode;
  if (notSetUp)
    body = (
      <div className="models-empty">
        <strong>Copilot isn't set up yet</strong>
        <span>Its models appear here once Copilot is signed in.</span>
        <button type="button" className="models-button" onClick={onGeneral}>
          Set up Copilot in General
        </button>
      </div>
    );
  else if (!catalog && failure !== null)
    body = (
      <div className="models-empty" title={failure}>
        <strong className="models-warning" role="status">
          <span className="models-dot" aria-hidden />
          Couldn't read Copilot's models
        </strong>
        <span>
          Copilot didn't answer. Your favourites, hidden models and start-on model are kept.
        </span>
        <button type="button" className="models-button" onClick={listModels}>
          Try again
        </button>
      </div>
    );
  else if (!catalog)
    body = (
      <div className="models-empty">
        <span role="status">Copilot's models are not read yet</span>
      </div>
    );
  else if (listed.length === 0)
    body = (
      <p className="models-card models-note">
        {own.length
          ? "Every model is hidden. Tick Show hidden to bring one back."
          : "Copilot lists no models this account can use."}
      </p>
    );
  else
    body = byMaker(listed).map(([maker, models]) => (
      <section key={maker} className="models-maker" aria-label={maker}>
        <h3>{maker}</h3>
        <ul className="models-card">
          {models.map(({ id, name }) => {
            const on = !prefs.hidden.includes(id);
            const star = prefs.starred.includes(id);
            return (
              <li key={id} className="models-row" data-off={on ? undefined : ""}>
                <button
                  type="button"
                  className="model-star"
                  aria-label={`${star ? "Unstar" : on ? "Star" : "Star and show"} ${name}`}
                  data-starred={star ? "" : undefined}
                  data-keeps-focus={`star:${id}`}
                  onClick={() => {
                    keep(`star:${id}`);
                    onVisit(starModel(visit, id));
                  }}
                >
                  <Icon name="star" size={15} filled={star} />
                </button>
                <span className="models-name">{name}</span>
                <button
                  type="button"
                  role="switch"
                  className="models-switch"
                  aria-checked={on}
                  aria-label={`Show ${name} in the picker`}
                  data-keeps-focus={id}
                  onClick={() => {
                    keep(id);
                    onVisit(switchModel(visit, id, !on));
                  }}
                />
              </li>
            );
          })}
        </ul>
      </section>
    ));

  return (
    <div className="models" ref={box}>
      <div className="models-card models-start">
        <div className="models-start-text">
          <label htmlFor="models-start">New threads start on</label>
          <span>A thread can change its model at any time.</span>
        </div>
        {select}
      </div>
      <section className="models-list" aria-labelledby="models-title">
        <div className="models-head">
          <div className="models-head-text">
            <h2 id="models-title">Copilot's models</h2>
            {catalog && (
              <p>Switched-off models stay out of the model picker. Starred ones go first.</p>
            )}
          </div>
          {catalog && offersShowHidden(own, visit) && (
            <label className="models-show-hidden">
              <input
                type="checkbox"
                checked={visit.showHidden}
                onChange={(event) => onVisit({ ...visit, showHidden: event.target.checked })}
              />
              Show hidden
            </label>
          )}
        </div>
        {catalog && failure !== null && (
          <div className="models-stale" title={failure}>
            <span className="models-dot" aria-hidden />
            <span role="status">
              Couldn't refresh Copilot's models.
              {catalogAt !== null && ` Showing the list from ${readAt(catalogAt)}.`}
            </span>
            <button type="button" className="models-button" onClick={listModels}>
              Try again
            </button>
          </div>
        )}
        {body}
        {catalog && notEnabled.length > 0 && (
          <Footnote
            text={`${names(notEnabled)} ${notEnabled.length === 1 ? "isn't" : "aren't"} enabled for this account`}
          />
        )}
        {catalog && notKnown.length > 0 && (
          <Footnote
            text={`Whether ${names(notKnown)} ${notKnown.length === 1 ? "is" : "are"} enabled for this account isn't known`}
          />
        )}
      </section>
    </div>
  );
}
