// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useLayoutEffect } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";

const covers = createStore(() => ({ open: 0 }));

/** Counts a dialog or drawer as over the page while it is open. */
export function useCovers(open: boolean) {
  useLayoutEffect(() => {
    if (!open) return;
    covers.setState((state) => ({ open: state.open + 1 }));
    return () => covers.setState((state) => ({ open: state.open - 1 }));
  }, [open]);
}

/** Whether something is over the page, so what it draws may not have been seen. */
export const isCovered = () => covers.getState().open > 0;
export const useCovered = () => useStore(covers, isCovered);
