// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useEffect } from "react";
import { useStore } from "zustand";
import { threadStore } from "./store.js";

const SHOWN_MS = 6000;

/** Why a press in the sidebar, or on a rollout's link, was refused; Undo after settling is in the sidebar. */
export function SettleToast() {
  const refused = useStore(threadStore, (state) => state.refused);
  useEffect(() => {
    if (!refused) return;
    const timer = setTimeout(() => threadStore.getState().dismissRefused(), SHOWN_MS);
    return () => clearTimeout(timer);
  }, [refused]);
  return (
    <div className="pin-notice settle-toast" data-placement="window" role="status">
      {refused && (
        <span className="pin-notice-body">
          <span className="pin-notice-text">{refused.reason}</span>
        </span>
      )}
    </div>
  );
}
