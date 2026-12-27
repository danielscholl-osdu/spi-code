// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { branchOf, landingBase, landingSide, threadRequestName } from "@spi-code/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { useStore } from "zustand";
import { redoElsewhere } from "../../threads/ChangesDock.js";
import type { ThreadSummary } from "../../threads/store.js";
import { changesStore, diffOf } from "./changes-store.js";
import { publicationStore } from "./publication-store.js";
import "./thread-tab.css";

type Changes = NonNullable<ReturnType<typeof changesStore.getState>["changes"][string]>;
type File = Extract<Changes, { state: "read" }>["files"][number];

function Counts({ file: { added, removed, untracked, unread } }: { file: File }) {
  if (added === null || removed === null)
    return untracked ? "new · not counted" : unread ? "not counted" : "binary";
  return (
    <>
      {untracked && "new · "}
      <ins>+{added}</ins> <del>−{removed}</del>
    </>
  );
}

const OWNED = { fork: "SPI's own code", upstream: "Upstream's code" } as const;

/** "provider/storage-azure · SPI's own code": where the file is, and who owns it. */
const whereWords = ({ path, owner }: File) =>
  [path.split("/").slice(0, -1).join("/"), owner && OWNED[owner]].filter(Boolean).join(" · ");

const kind = (line: string) =>
  /^(?:\+\+\+|---) /u.test(line)
    ? undefined
    : line.startsWith("+")
      ? "added"
      : line.startsWith("-")
        ? "removed"
        : undefined;

function Patch({ id, path }: { id: string; path: string }) {
  const diff = useStore(changesStore, (state) => diffOf(state, id, path));
  useEffect(() => {
    if (!diff) changesStore.getState().readDiff(id, path);
  }, [diff, id, path]);
  if (!diff || diff.state === "reading") return <p className="thread-field-quiet">Reading…</p>;
  if (diff.state === "not read")
    return (
      <p className="panel-empty" data-quiet="not-read">
        {`⌀ Not read. ${diff.reason}`}
      </p>
    );
  return (
    <pre className="thread-diff" data-diff={path}>
      {diff.patch
        .replace(/\n$/u, "")
        .split("\n")
        .map((line, index) => (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: a patch's lines are fixed once read.
            key={index}
            data-line={kind(line)}
          >
            {line || " "}
          </span>
        ))}
      {diff.truncated && <span data-line="cut">The rest of this diff is too large to show.</span>}
    </pre>
  );
}

/** Each changed file against the commit the thread's branch was cut from, a unified diff when opened. */
export function ChangesTab({ id, summary }: { id: string; summary: ThreadSummary | undefined }) {
  const changes = useStore(changesStore, (state) => state.changes[id]);
  useEffect(() => {
    if (!changesStore.getState().changes[id]) changesStore.getState().refresh(id);
  }, [id]);
  const [open, setOpen] = useState<string | null>();
  const landsIn = summary?.thread.landsIn;
  const publication = useStore(publicationStore, (state) => state.publications[id]);
  const landing = branchOf(landsIn);
  const against =
    landing?.target === "request"
      ? threadRequestName(landing)
      : landing && (landingBase(landing, publication) ?? "upstream");
  const side = landingSide(landsIn);
  const scope = summary?.thread.scope;
  const refresh = () => changesStore.getState().refresh(id);
  const files = changes?.state === "read" ? changes.files : [];
  const shown = open === undefined && files.length === 1 ? files[0]?.path : open;
  let body: ReactNode;
  if (!changes || changes.state === "reading")
    body = <p className="thread-field-quiet">Reading the worktree…</p>;
  else if (changes.state === "asking")
    body = (
      <p className="panel-empty" data-quiet="asking">
        ⌀ An Asking thread has no worktree, so nothing has changed.
      </p>
    );
  else if (changes.state === "not read")
    body = (
      <p className="panel-empty" data-quiet="not-read">
        {`⌀ The worktree was not read. ${changes.reason}`}
      </p>
    );
  else if (changes.files.length === 0)
    body = (
      <p className="panel-empty" data-quiet="none">
        ⌀ No changes yet.
      </p>
    );
  else
    body = (
      <ul className="thread-changes" aria-label="Changed files">
        {changes.files.map((file) => (
          <li key={file.path}>
            <button
              type="button"
              className="thread-change"
              title={file.path}
              aria-expanded={shown === file.path}
              onClick={() => setOpen(shown === file.path ? null : file.path)}
            >
              <b>{file.path.split("/").at(-1)}</b>
              <span className="thread-change-counts">
                <Counts file={file} />
              </span>
              {whereWords(file) && <small>{whereWords(file)}</small>}
            </button>
            {side && scope && file.owner && file.owner !== side && (
              <p className="thread-owner-mismatch">
                {file.owner === "upstream"
                  ? "Upstream owns this file. "
                  : "This is the fork's own file. "}
                <button
                  type="button"
                  onClick={() => file.owner && redoElsewhere(scope, file.path, file.owner)}
                >
                  {file.owner === "upstream" ? "Redo upstream" : "Redo on Fork · main"}
                </button>
              </p>
            )}
            {shown === file.path && <Patch id={id} path={file.path} />}
          </li>
        ))}
      </ul>
    );
  return (
    <section className="thread-changes-tab" aria-label="Changes">
      <div className="thread-changes-head">
        <h3>{against ? `Changes against ${against}` : "Changes"}</h3>
        <button
          type="button"
          onClick={refresh}
          disabled={changes?.state === "reading" || changes?.state === "asking"}
        >
          Refresh
        </button>
      </div>
      {body}
    </section>
  );
}
