// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutBar } from "@spi-code/contracts";
import type { ReactNode } from "react";
import { useStore } from "zustand";
import { isReachable, useRegistry } from "../app/routes.js";
import { Icon } from "../components/icons/Icon.js";
import { LinkPill } from "../components/kit/LinkPill.js";
import { watchStore } from "../store/watch.js";
import { canStartIn } from "../threads/scopes.js";
import { askIn } from "../threads/start.js";
import { NEW_THREAD } from "../threads/store.js";
import { TimedText } from "../time.js";
import { forksWord } from "../views/today/fleet.js";
import { bare } from "./ActArea.js";

function Out({ url, children }: { url: string; children: ReactNode }) {
  return (
    <a
      className="rp-out"
      href={url}
      title={url}
      onClick={(event) => {
        event.preventDefault();
        void window.spi?.openExternal(url);
      }}
    >
      {children}
      <Icon name="external" size={13} />
    </a>
  );
}

function Cell({ label, bad, children }: { label: string; bad?: boolean; children: ReactNode }) {
  return (
    <div className="rp-fact" data-tone={bad ? "bad" : undefined}>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function Fact({ fact: { label, text, tone, url } }: { fact: RolloutBar["facts"][number] }) {
  const words = <TimedText text={text} hint={false} />;
  return (
    <Cell label={label} bad={tone === "bad"}>
      {url && tone === "pill" ? (
        <LinkPill
          link={{ kind: "pr", label: text, url }}
          label={text}
          accessibleName={`${label} ${text}`}
        />
      ) : url ? (
        <Out url={url}>{words}</Out>
      ) : (
        words
      )}
    </Cell>
  );
}

/** The change as the fork furthest behind takes it, which shows all of it. */
function widest(bars: readonly RolloutBar[]) {
  const changes = bars.flatMap(({ change }) => change ?? []);
  const size = (at: (typeof changes)[number]) => [at.files, at.added + at.removed] as const;
  return changes.length === bars.length
    ? changes.reduce((most, next) => {
        const [files, lines] = size(next);
        const [mostFiles, mostLines] = size(most);
        return files > mostFiles || (files === mostFiles && lines > mostLines) ? next : most;
      })
    : undefined;
}

function AskCopilot({ bar: { service, word, run } }: { bar: RolloutBar }) {
  const tree = useStore(watchStore, (state) => state.snapshot?.body.tree);
  const threads = isReachable({ kind: "thread", id: NEW_THREAD }, useRegistry());
  if (!run || !threads || !canStartIn(service, tree)) return null;
  return (
    <button
      type="button"
      className="rp-button"
      data-look="quiet"
      onClick={() =>
        askIn(
          service,
          {
            subject: `service:${service}`,
            label: `${service} · ${word}`,
            scope: service,
            origin: `Started from Rollout › ${service}`,
            urls: [run.url],
          },
          run.url,
        )
      }
    >
      Ask Copilot
    </button>
  );
}

/** What is known of the selected fork, or what every selected fork shares. */
export function Facts({ bars }: { bars: readonly RolloutBar[] }) {
  const [bar, ...others] = bars;
  if (!bar) return null;
  const one = others.length === 0;
  const change = widest(bars);
  const facts = bar.facts.filter(({ label, text, url }) =>
    others.every((other) =>
      other.facts.some((fact) => fact.label === label && fact.text === text && fact.url === url),
    ),
  );
  /** Core leads each fork's facts with its name and its pull request. */
  const lead = one ? facts.filter(({ label }) => label === "Fork" || label === "PR") : [];
  return (
    <div className="rp-strip">
      <dl className="rp-facts">
        {!one && <Cell label="Selected">{forksWord(bars.length)}</Cell>}
        {lead.map((fact) => (
          <Fact key={fact.label} fact={fact} />
        ))}
        {change && (
          <Cell label="Change">
            <Out url={change.url}>
              {change.files} {change.files === 1 ? "file" : "files"}{" "}
              <span className="rp-removed">−{change.removed}</span>{" "}
              <span className="rp-added">+{change.added}</span>
            </Out>
          </Cell>
        )}
        {facts
          .filter((fact) => !lead.includes(fact))
          .map((fact) => (
            <Fact key={fact.label} fact={fact} />
          ))}
      </dl>
      {one && (bar.links?.length || bar.run) && (
        <div className="rp-links">
          {bar.links?.map(({ label, url }) => (
            <button
              key={url}
              type="button"
              className="rp-button"
              data-look="quiet"
              title={url}
              onClick={() => void window.spi?.openExternal(url)}
            >
              {bare(label)}
              <Icon name="external" size={13} />
            </button>
          ))}
          <AskCopilot bar={bar} />
        </div>
      )}
    </div>
  );
}
