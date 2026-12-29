// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceRow } from "@spi-code/contracts";
import { useNow } from "../../components/evidence/useNow.js";
import { when } from "../../time.js";
import { GapMark } from "../today/marks.js";
import { partsText } from "./parts.js";
import "./runs.css";

/** A workflow's attempts, oldest to newest; those that don't fit drop from the oldest. */
export function Bars({ name, bars }: { name: string; bars: NonNullable<ServiceRow["bars"]> }) {
  const now = useNow(60_000);
  return (
    <span className="service-bars">
      {[...bars].reverse().map(({ id, state, result, at, attempt, on, url }) => {
        const label = [name, result, at && when(at, { now }), `attempt ${attempt}`, on]
          .filter(Boolean)
          .join(" · ");
        return (
          <a
            key={id}
            href={url}
            data-state={state}
            title={label}
            onClick={(event) => {
              event.preventDefault();
              void window.spi?.openExternal(url);
            }}
          >
            <span className="visually-hidden">{label}</span>
          </a>
        );
      })}
    </span>
  );
}

/** Status on a saved sweep whose row has no `states`: the latest result as a bare word, its not-read mark, then what runs. */
export function Result({ row: { result, gaps, running } }: { row: ServiceRow }) {
  const now = useNow(60_000);
  return (
    <span className="service-result">
      <span>
        {result}
        {gaps?.map(({ id, text }) => (
          <GapMark key={id} what={text} />
        ))}
      </span>
      {running && (
        <span className="service-result-running" data-state={running.text}>
          {partsText([running], now)}
        </span>
      )}
    </span>
  );
}
