// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { AlertDialog } from "@base-ui/react/alert-dialog";
import { useCovers } from "../../app/covered.js";
import type { ThreadSummary } from "../../threads/store.js";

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
  useCovers(open);
  const { title, landsIn } = thread.thread;
  return (
    <AlertDialog.Root open={open} onOpenChange={onOpenChange}>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="thread-delete-backdrop" />
        <AlertDialog.Popup className="thread-delete">
          <AlertDialog.Title className="thread-delete-title">Delete thread?</AlertDialog.Title>
          <AlertDialog.Description className="thread-delete-why">
            {title ?? "Untitled thread"}
          </AlertDialog.Description>
          {landsIn && landsIn.target !== "asking" && (
            <p className="thread-delete-keeps">Keeps branch {landsIn.branch}</p>
          )}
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
