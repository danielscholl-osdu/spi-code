// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { AlertDialog } from "@base-ui/react/alert-dialog";
import type { ThreadSummary } from "../../threads/store.js";

/** What a delete leaves behind: the thread's worktree and branch, and the request it has. */
function kept({ landsIn, request }: ThreadSummary["thread"]): string | null {
  const parts = [
    ...(landsIn && landsIn.target !== "asking"
      ? [`Branch ${landsIn.branch} and its worktree stay on this computer.`]
      : []),
    ...(request
      ? [`${request.forge === "github" ? "PR #" : "MR !"}${request.requestNumber} is not changed.`]
      : []),
  ];
  return parts.length ? parts.join(" ") : null;
}

export function DeleteThreadDialog({
  thread,
  open,
  onOpenChange,
  onDelete,
}: {
  thread: ThreadSummary;
  open: boolean;
  onOpenChange(open: boolean): void;
  onDelete(): void;
}) {
  const stays = kept(thread.thread);
  return (
    <AlertDialog.Root open={open} onOpenChange={onOpenChange}>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="thread-delete-backdrop" />
        <AlertDialog.Popup className="thread-delete">
          <AlertDialog.Title className="thread-delete-title">
            Delete “{thread.thread.title ?? "Untitled thread"}”?
          </AlertDialog.Title>
          <AlertDialog.Description className="thread-delete-why">
            It leaves SPI Code for good. This cannot be undone.{stays && ` ${stays}`}
          </AlertDialog.Description>
          <div className="thread-delete-actions">
            <AlertDialog.Close className="thread-delete-button">Cancel</AlertDialog.Close>
            <AlertDialog.Close className="thread-delete-button" data-danger onClick={onDelete}>
              Delete
            </AlertDialog.Close>
          </div>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
