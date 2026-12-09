// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RepoEntry } from "@spi-code/contracts";
import { LinkPill } from "../kit/LinkPill.js";

const COLUMNS = [
  ["issues", "Issues", "human · other"],
  ["changes", "Pull Requests", ""],
  ["dependabot", "Dependabot Bumps", ""],
  ["vulnerabilities", "Vulnerabilities", "ours · upstream"],
  ["codeScanning", "Code scanning", "ours · upstream"],
] as const;

export const isReadFigure = (value: string) => !/^(?:\?|not read yet)?$/i.test(value.trim());

const readColumns = (repository: RepoEntry) =>
  COLUMNS.filter(([key]) => isReadFigure(repository.cells[key].text));

const isLowerBound = (value: string) => value.trim().endsWith("+");

/**
 * The same facts on one line: the repository, linked when its URL is known, then each read figure.
 * A column whose list was not read says so, unless its figure is a lower bound.
 */
export function RepositoryFactsLine({
  repository,
  pointer,
  url,
  notRead = [],
}: {
  repository: RepoEntry;
  pointer: string;
  url?: string | undefined;
  notRead?: readonly (keyof RepoEntry["cells"])[] | undefined;
}) {
  return (
    <p className="repository-facts-line" data-pointer={`${pointer}/cells`}>
      {url ? (
        <LinkPill link={{ kind: "other", label: repository.name, url }} />
      ) : (
        <span>{repository.name}</span>
      )}
      {COLUMNS.map(([key, label]) => {
        const cell = repository.cells[key];
        const unread = notRead.includes(key) && !isLowerBound(cell.text);
        if (!unread && !isReadFigure(cell.text)) return null;
        return (
          <span key={key} data-pointer={`${pointer}/cells/${key}`}>
            {" · "}
            {label}{" "}
            {unread ? (
              <span data-not-read>not read</span>
            ) : (
              <>
                <span data-tone={cell.tone}>{cell.text}</span>
                {cell.rest && <span data-muted={cell.fade || undefined}>{cell.rest}</span>}
              </>
            )}
          </span>
        );
      })}
    </p>
  );
}

export function RepositoryFacts({
  repository,
  pointer,
}: {
  repository: RepoEntry;
  pointer: string;
}) {
  const columns = readColumns(repository);
  if (columns.length === 0) return null;
  return (
    <section className="card repository-counts" data-pointer={`${pointer}/cells`}>
      <h3>
        {repository.group === "program" ? "Program" : "Forks"} · {repository.name}
      </h3>
      <dl>
        {columns.map(([key, label, sub]) => {
          const cell = repository.cells[key];
          return (
            <div key={key} data-pointer={`${pointer}/cells/${key}`}>
              <dt>
                {label}
                {sub && <small> · {sub}</small>}
              </dt>
              <dd>
                <span data-tone={cell.tone}>{cell.text}</span>
                {cell.rest && <span data-muted={cell.fade || undefined}>{cell.rest}</span>}
              </dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}
