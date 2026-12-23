// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useEffect } from "react";
import { useStore } from "zustand";
import { threadStore } from "./store.js";

const SHOWN_MS = 6000;

/** Why a thread was not deleted; Undo after settling is in the sidebar. */
export function SettleToast() {
  const notDeleted = useStore(threadStore, (state) => state.notDeleted);
  useEffect(() => {
    if (!notDeleted) return;
    const timer = setTimeout(() => threadStore.getState().dismissNotDeleted(), SHOWN_MS);
    return () => clearTimeout(timer);
  }, [notDeleted]);
  return (
    <div className="pin-notice settle-toast" data-placement="window" role="status">
      {notDeleted && (
        <span className="pin-notice-body">
          <span className="pin-notice-text">{notDeleted}</span>
        </span>
      )}
    </div>
  );
}
