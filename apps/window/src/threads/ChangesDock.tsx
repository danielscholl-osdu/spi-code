// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type ChangesBar,
  changesBar,
  filesWords,
  type OwnerSide,
  openingWords,
  ownerMismatch,
  type PlaceFacts,
  threadRequestName,
} from "@spi-code/contracts";
import { useId, useState } from "react";
import { useStore } from "zustand";
import { Icon } from "../components/icons/Icon.js";
import { publicationStore } from "../panels/thread/publication-store.js";
import { clockTime } from "../time.js";
import { RequestPill, Spinner } from "./parts.js";
import { askIn } from "./start.js";
import { type ThreadSummary, threadStore } from "./store.js";

const fileName = (path: string) => path.split("/").at(-1) ?? path;
/** "provider/storage-azure" for a provider's file, else its top folder. */
const ownedFolder = (path: string) =>
  path
    .split("/")
    .slice(0, path.startsWith("provider/") ? 2 : 1)
    .join("/");

/** Another thread redoes the change where the file's owner takes it. */
export function redoElsewhere(scope: string, path: string, owner: OwnerSide) {
  const upstream = owner === "upstream";
  askIn(scope, null, {
    landsIn: upstream ? "upstream" : "fork-main",
    text: `Redo the change to ${path} in this thread, which lands in ${upstream ? "Upstream" : "Fork · main"}.`,
  });
}

function OwnerStrip({ facts, scope }: { facts: PlaceFacts; scope: string }) {
  const mismatch = ownerMismatch(facts.changes, facts.thread.landsIn);
  if (!mismatch) return null;
  const { path, owner } = mismatch;
  const upstream = owner === "upstream";
  return (
    <div className="thread-bar thread-bar--warn" role="status">
      <span className="thread-bar-words">
        {upstream ? "Upstream" : "The fork"} owns {fileName(path)}{" "}
        <span>
          {upstream
            ? "· the next sync overwrites a change made here"
            : `· ${ownedFolder(path)} is SPI's own code`}
        </span>
      </span>
      <button
        type="button"
        className="thread-btn"
        onClick={() => redoElsewhere(scope, path, owner)}
      >
        {upstream ? "Redo upstream" : "Redo on Fork · main"}
      </button>
    </div>
  );
}

const guardWords = ({ path, expects }: NonNullable<ChangesBar["guard"]>) =>
  `Changes ${path} · type ${expects} to push`;

function GuardInput({
  guard,
  value,
  onChange,
}: {
  guard: NonNullable<ChangesBar["guard"]>;
  value: string;
  onChange(value: string): void;
}) {
  const id = useId();
  return (
    <>
      <label htmlFor={id} className="thread-bar-words">
        Changes {guard.path} <span>· type {guard.expects} to push</span>
      </label>
      <input
        id={id}
        className="thread-guard"
        value={value}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
      />
    </>
  );
}

/** What the thread's branch changed and the one step that sends it on, with what that step asks first. */
export function ChangesDock({
  id,
  summary,
  facts,
  running,
  onReview,
  onOpenLink,
}: {
  id: string;
  summary: ThreadSummary;
  facts: PlaceFacts;
  running: boolean;
  onReview(): void;
  onOpenLink(url: string): void;
}) {
  const outcome = useStore(publicationStore, (state) => state.outcomes[id]);
  const readAt = useStore(publicationStore, (state) => state.readAt[id]);
  const discarding = useStore(threadStore, (state) => state.discarding[id]);
  const [asking, setAsking] = useState<"open" | "discard" | null>(null);
  const [title, setTitle] = useState("");
  const [typed, setTyped] = useState("");
  const field = useId();
  const bar = changesBar(facts);
  if (!bar || running) return null;
  const { counts, action, guard, request } = bar;
  const discards = bar.discards && !summary.jobRunning;
  const publishing = outcome?.outcome === "publishing";
  const confirmed = !guard || typed.trim() === guard.expects;
  const publish = (words: string, updates?: number) => {
    const { changes, publication } = facts;
    if (changes?.state !== "read" || publication?.state !== "ready" || !confirmed || publishing)
      return;
    if (publication.observedHead === undefined) return;
    publicationStore
      .getState()
      .publish(
        id,
        changes.head,
        publication.observedHead,
        words.trim() || (summary.thread.title ?? "Changes from SPI Code"),
        guard ? typed.trim() : undefined,
        updates,
      );
    setAsking(null);
    setTyped("");
  };
  const { landsIn } = facts.thread;
  const owner = summary.thread.scope;
  const moved = outcome?.outcome === "refused" && outcome.code === "moved";
  /** A refused press asked for a value; once the push is read again, that read says which. */
  const asks =
    outcome?.outcome === "refused" &&
    outcome.code === "confirm" &&
    facts.publication?.state === "ready";
  const kept =
    !moved &&
    !(asks && !guard) &&
    (outcome?.outcome === "refused" ||
      outcome?.outcome === "failed" ||
      outcome?.outcome === "not known")
      ? outcome
      : undefined;
  const branchPushed = kept !== undefined && kept.outcome !== "refused" && kept.pushed;
  /** The branch reached its remote, so only its request can be missing. */
  const onlyRequest = branchPushed || bar.pushed !== undefined;
  const landed = kept?.outcome === "not known" && !branchPushed && bar.pushed === "read";
  const failed = landed || (onlyRequest && request) ? undefined : kept;
  const why = bar.pushed ? failed?.reason.replace(/ Nothing was pushed\.$/u, "") : failed?.reason;
  const opening = asking === "open" && action?.kind === "open" ? openingWords(facts) : undefined;
  const remote = facts.thread.request
    ? `${threadRequestName(facts.thread.request)}'s branch`
    : landsIn && landsIn.target !== "asking"
      ? landsIn.branch
      : "The branch";
  return (
    <>
      {moved && (
        <div className="thread-bar thread-bar--warn" role="status">
          <span className="thread-bar-words">
            {remote} moved{readAt ? ` since ${clockTime(readAt, { hint: false })}` : ""}{" "}
            <span>· push refused</span>
          </span>
          <button
            type="button"
            className="thread-btn"
            onClick={() => publicationStore.getState().update(id)}
          >
            Update
          </button>
        </div>
      )}
      {failed && (
        <div className="thread-bar thread-bar--warn" role="status">
          <span className="thread-bar-words">
            {onlyRequest
              ? `${bar.forge === "gitlab" ? "MR" : "PR"} not confirmed`
              : failed.outcome === "not known"
                ? "Push not confirmed"
                : "Not pushed"}{" "}
            <span>· {asks && guard ? guardWords(guard) : why}</span>
          </span>
          <button
            type="button"
            className="thread-btn"
            onClick={() => publicationStore.getState().update(id)}
          >
            Check again
          </button>
        </div>
      )}
      {bar.blocked && !failed && !moved && !publishing && (
        <div className="thread-bar thread-bar--warn" role="status">
          <span className="thread-bar-words">{bar.blocked}</span>
          <button
            type="button"
            className="thread-btn"
            onClick={() => publicationStore.getState().update(id)}
          >
            Check again
          </button>
        </div>
      )}
      {discarding?.state === "kept" && !request && (
        <div className="thread-bar thread-bar--warn" role="status">
          <span className="thread-bar-words">
            Not discarded <span>· {discarding.reason}</span>
          </span>
        </div>
      )}
      {opening && (
        <form
          className="thread-bar thread-confirm"
          aria-label={opening.title}
          onSubmit={(event) => {
            event.preventDefault();
            publish(title);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            setAsking(null);
          }}
        >
          <b>{opening.title}</b>
          <div className="thread-confirm-rows">
            {opening.rows.map(([key, value]) => (
              <div key={key}>
                <span>{key}</span>
                <span>{value}</span>
              </div>
            ))}
            <div>
              <label htmlFor={field}>Title</label>
              <input
                id={field}
                value={title}
                maxLength={200}
                // biome-ignore lint/a11y/noAutofocus: the operator just asked for this form.
                autoFocus
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>
          </div>
          <div className="thread-confirm-end">
            {guard && <GuardInput guard={guard} value={typed} onChange={setTyped} />}
            <button type="button" className="thread-btn" onClick={() => setAsking(null)}>
              Cancel
            </button>
            <button type="submit" className="thread-go" disabled={!confirmed || !title.trim()}>
              {opening.button}
            </button>
          </div>
        </form>
      )}
      <OwnerStrip facts={facts} scope={owner} />
      {discards && asking === "discard" ? (
        <div className="thread-bar" role="alertdialog" aria-label="Discard the branch">
          <span className="thread-bar-words">
            Discard {bar.branch} and its {counts.files} changed{" "}
            {counts.files === 1 ? "file" : "files"}?
          </span>
          <button type="button" className="thread-btn" onClick={() => setAsking(null)}>
            Keep
          </button>
          <button
            type="button"
            className="thread-btn thread-btn--danger"
            onClick={() => {
              setAsking(null);
              const { read } = publicationStore.getState();
              threadStore.getState().discard(id, () => read(id));
            }}
          >
            Discard
          </button>
        </div>
      ) : (
        <div className="thread-bar thread-changes-bar">
          <button type="button" className="thread-quiet thread-bar-count" onClick={onReview}>
            {filesWords(counts.files)} changed <ins>+{counts.added}</ins>{" "}
            <del>−{counts.removed}</del>
          </button>
          <Icon name={bar.forge} size={13} className="thread-bar-forge" />
          <span className="thread-bar-where" title={bar.where}>
            {bar.where}
          </span>
          <span className="thread-bar-space" />
          {!opening && action?.kind === "push" && guard && !action.disabled && (
            <GuardInput guard={guard} value={typed} onChange={setTyped} />
          )}
          {discards && !opening && (
            <button
              type="button"
              className="thread-quiet"
              disabled={discarding?.state === "discarding"}
              onClick={() => setAsking("discard")}
            >
              {discarding?.state === "discarding" ? "Discarding" : "Discard"}
            </button>
          )}
          <button type="button" className="thread-btn" onClick={onReview}>
            Review
          </button>
          {publishing ? (
            <span className="thread-bar-busy" role="status">
              <Spinner /> Pushing
            </span>
          ) : (
            action &&
            !opening && (
              <button
                type="button"
                className="thread-go"
                disabled={action.disabled !== undefined || (action.kind === "push" && !confirmed)}
                title={action.disabled}
                onClick={() => {
                  if (action.kind === "open") {
                    setTitle(summary.thread.title ?? "");
                    setAsking("open");
                  } else publish(summary.thread.title ?? "", action.updates);
                }}
              >
                {action.words}
              </button>
            )
          )}
          {request && !action && !publishing && (
            <RequestPill words={request.words} url={request.url} onOpenLink={onOpenLink} />
          )}
        </div>
      )}
    </>
  );
}
