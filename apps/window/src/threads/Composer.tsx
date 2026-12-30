// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isCovered } from "../app/covered.js";
import { isMacPlatform } from "../app/shortcuts.js";
import { Icon } from "../components/icons/Icon.js";
import { LandsInChip } from "./LandsInChip.js";
import { ModelPicker } from "./ModelPicker.js";
import { CHIP_ONLY_PROMPT, putBack } from "./store.js";
import type { ComposerProps, PlaceOption } from "./types.js";

const MENTION = /(^|\s)@([\w.-]*)$/;

function mentionAt(text: string, caret: number): { from: number; query: string } | null {
  const match = MENTION.exec(text.slice(0, caret));
  if (!match) return null;
  return { from: caret - (match[2]?.length ?? 0) - 1, query: (match[2] ?? "").toLowerCase() };
}

const mentionKey = (mention: { from: number; query: string } | null) =>
  mention ? `${mention.from}:${mention.query}` : null;

function placeholder({ context, draft, asking, running }: ComposerProps) {
  if (context.length > 0) return CHIP_ONLY_PROMPT;
  if (draft) return "Ask or describe a change, @ to add a page";
  if (asking) return "Send to decline and redirect";
  if (running) return "Add to this, or change direction";
  return "Ask for a follow-up, @ to add a page";
}

export function Composer(props: ComposerProps) {
  const [text, setText] = useState(props.initialText ?? "");
  const [caret, setCaret] = useState(props.initialText?.length ?? 0);
  const [preview, setPreview] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const { supervised } = props;
  const [dismissed, setDismissed] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const { running, context, onStop, stopping } = props;
  const previewed = context.find(({ id }) => id === preview);
  if (preview && !previewed) setPreview(null);

  const mention = mentionAt(text, caret);
  const taken = new Set(context.map(({ id }) => id));
  const mentioned = !adding && mention !== null && mentionKey(mention) !== dismissed;
  const choices =
    mentioned || adding
      ? props.places.filter(
          (place) =>
            !taken.has(place.id) &&
            (!mentioned || place.label.toLowerCase().includes(mention.query)),
        )
      : [];
  const offers = adding && supervised !== undefined;
  const options = choices.length + (offers ? 1 : 0);
  const at = Math.min(highlight, options - 1);

  useEffect(() => {
    if (!adding) return;
    const close = (event: MouseEvent) => {
      if (!box.current?.contains(event.target as Node)) setAdding(false);
    };
    const leave = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (!box.current?.contains(event.target as Node)) return;
      event.preventDefault();
      setAdding(false);
      input.current?.focus();
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", leave);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", leave);
    };
  }, [adding]);
  useEffect(() => {
    // A refused draft can come back under a dialog, whose next key is not for this box.
    if (props.draft && !isCovered()) input.current?.focus();
  }, [props.draft]);
  useEffect(() => {
    if (!running || stopping) return;
    const stop = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (event.target !== document.body && event.target !== input.current) return;
      event.preventDefault();
      onStop();
    };
    window.addEventListener("keydown", stop);
    return () => window.removeEventListener("keydown", stop);
  }, [running, stopping, onStop]);
  const restored = useRef("");
  const took = useRef<object | undefined>(undefined);
  const selection = useRef<[number, number] | null>(null);
  const { returned, onReturned, onType } = props;
  useEffect(() => {
    if (!returned || took.current === returned) return;
    took.current = returned;
    const field = input.current;
    const typed = returned.typed ?? "";
    let next = typed + (field?.value ?? "");
    let [start, end] = field
      ? [field.selectionStart + typed.length, field.selectionEnd + typed.length]
      : [next.length, next.length];
    for (const words of returned.words) {
      const back = putBack(next, restored.current, words);
      next = back.text;
      restored.current = back.restored;
      if (start >= back.at) start += back.length;
      if (end >= back.at) end += back.length;
    }
    selection.current = [start, end];
    setText(next);
    setCaret(end);
    if (returned.focus) field?.focus();
    onReturned?.();
    onType?.(next);
  }, [returned, onReturned, onType]);
  useLayoutEffect(() => {
    if (!selection.current) return;
    input.current?.setSelectionRange(...selection.current);
    selection.current = null;
  });

  const addPlace = (place: PlaceOption) => {
    if (mentioned) {
      const rest = `${text.slice(0, mention.from)}${text.slice(caret)}`;
      setText(rest);
      setCaret(mention.from);
      onType?.(rest);
    }
    setAdding(false);
    setHighlight(0);
    props.onAddPlace?.(place);
    input.current?.focus();
  };

  const supervise = () => {
    supervised?.onChange(!supervised.on);
    setAdding(false);
    setHighlight(0);
    input.current?.focus();
  };

  const typed = text.trim().length > 0;
  const chipOnly = !typed && context.length > 0;
  const canSend = props.canSend !== false && !props.starting && (typed || chipOnly);
  const send = (later = false) => {
    if (!canSend) return;
    props.onSend({
      text: chipOnly ? CHIP_ONLY_PROMPT : text.trim(),
      words: text,
      chipOnly,
      ...(running && !props.asking ? { mode: later ? ("next" as const) : ("steer" as const) } : {}),
    });
    if (props.draft) return;
    restored.current = "";
    setText("");
    setCaret(0);
    setDismissed(null);
  };

  return (
    <div ref={box} className="thread-composer" data-draft={props.draft || undefined}>
      {context.length > 0 && (
        <div className="thread-chips">
          {context.map((chip) => (
            <span key={chip.id} className="thread-chip">
              <button
                type="button"
                aria-expanded={preview === chip.id}
                onClick={() => setPreview(preview === chip.id ? null : chip.id)}
              >
                {chip.label}
              </button>
              <button
                type="button"
                aria-label={`Remove ${chip.label}`}
                onClick={() => props.onRemoveContext(chip.id)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      {previewed && <pre className="thread-chip-preview">{previewed.preview}</pre>}
      <textarea
        ref={input}
        aria-label="Message Copilot"
        rows={2}
        value={text}
        placeholder={placeholder(props)}
        onChange={(event) => {
          const value = event.target.value;
          const at = event.target.selectionStart ?? value.length;
          setText(value);
          setCaret(at);
          setHighlight(0);
          setAdding(false);
          onType?.(value);
          if (mentionKey(mentionAt(value, at)) !== dismissed) setDismissed(null);
        }}
        onSelect={(event) => setCaret(event.currentTarget.selectionStart ?? 0)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (options > 0) {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const step = event.key === "ArrowDown" ? 1 : -1;
              setHighlight((at + step + options) % options);
              return;
            }
            if (event.key === "Enter" || (event.key === "Tab" && mentioned)) {
              event.preventDefault();
              const place = choices[at];
              if (place) addPlace(place);
              else supervise();
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              setAdding(false);
              setDismissed(mentionKey(mention));
              return;
            }
          }
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            send(event.altKey);
          }
        }}
      />
      {options > 0 && (
        <ul className="thread-menu" aria-label={offers ? "Add to the message" : "Pages"}>
          {choices.map((place, index) => (
            <li key={place.id}>
              <button
                type="button"
                data-on={index === at || undefined}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => addPlace(place)}
              >
                <span>{place.label}</span>
                {place.detail && <small>{place.detail}</small>}
              </button>
            </li>
          ))}
          {offers && (
            <li className="thread-supervised">
              <button
                type="button"
                aria-pressed={supervised.on}
                data-on={at === choices.length || undefined}
                onMouseDown={(event) => event.preventDefault()}
                onClick={supervise}
              >
                <span>Supervised</span>
                <small>
                  {supervised.on
                    ? "On · Copilot asks before each edit"
                    : "Off · edits on the branch don't ask"}
                </small>
              </button>
            </li>
          )}
        </ul>
      )}
      {props.notice && (
        <p className="thread-notice" role="status">
          {props.notice}
        </p>
      )}
      <div className="thread-composer-row">
        <button
          type="button"
          className="thread-add"
          aria-label="Add context"
          title={supervised ? "Add a page, or turn Supervised on or off" : "Add a page"}
          aria-expanded={adding}
          disabled={props.places.length === 0 && !supervised}
          onClick={() => {
            setAdding(!adding);
            setDismissed(mentionKey(mention));
            setHighlight(0);
            input.current?.focus();
          }}
        >
          +
        </button>
        {props.landsIn && <LandsInChip {...props.landsIn} />}
        {running && typed && !props.asking && (
          <span className="thread-steer-hint">
            {`↵ steer · ${isMacPlatform() ? "⌥" : "Alt+"}↵ next turn`}
          </span>
        )}
        <ModelPicker
          models={props.models}
          fusionTiers={props.fusionTiers}
          choice={props.choice}
          account={props.account}
          onChoose={props.onChoose}
          onRefresh={props.onRefreshModels}
          onOpenLink={props.onOpenLink}
        />
        {running && (
          <button
            type="button"
            className="thread-send thread-send--stop"
            aria-label="Stop"
            title={stopping ? "Stopping…" : "Stop (Esc)"}
            disabled={stopping}
            onClick={onStop}
          >
            <span aria-hidden="true" />
          </button>
        )}
        {(canSend || !running) && (
          <button
            type="button"
            className="thread-send"
            aria-label="Send"
            title="Send ↵"
            disabled={!canSend}
            onClick={(event) => send(event.altKey)}
          >
            <Icon name="arrowUp" size={15} stroke={2} />
          </button>
        )}
      </div>
    </div>
  );
}
