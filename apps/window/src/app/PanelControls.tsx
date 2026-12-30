// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT
//
// Copyright (c) 2026 T3 Tools Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

import { useCallback, useEffect, useRef } from "react";
import { useStore } from "zustand";
import { sweepSegment } from "../components/capsule/sweep.js";
import { Icon } from "../components/icons/Icon.js";
import { StatusDotMark } from "../components/sidebar/ProgramSidebar.js";
import { sidebarTones, useSidebarRows } from "../components/sidebar/sidebar-rows.js";
import { statusDot } from "../components/sidebar/status-marks.js";
import { SidebarTrigger, useSidebar } from "../components/sidebar/ui-sidebar.js";
import { watchStore } from "../store/watch.js";
import { countInterrupts } from "../views/today/selectors.js";
import type { Route } from "./routes.js";
import { ariaShortcut, matchesShortcut, shortcutLabel } from "./shortcuts.js";

/** Opening the narrow sidebar closes the side panel, and opening the side panel closes the narrow sidebar. */
function useNarrowSidebar(rightPanelOpen: boolean, onCloseRightPanel?: () => void) {
  const { toggleSidebar, isMobile, openMobile, setOpenMobile } = useSidebar();
  const closePanel = useCallback(() => {
    if (isMobile && !openMobile && rightPanelOpen) onCloseRightPanel?.();
  }, [isMobile, openMobile, rightPanelOpen, onCloseRightPanel]);
  const was = useRef(rightPanelOpen);
  useEffect(() => {
    if (rightPanelOpen && !was.current && isMobile) setOpenMobile(false);
    was.current = rightPanelOpen;
  }, [rightPanelOpen, isMobile, setOpenMobile]);
  return { toggleSidebar, closePanel };
}

/** The shell's panel shortcuts: sidebar (B) and Find (K). */
export function PanelShortcuts({
  rightPanelOpen = false,
  onCloseRightPanel,
  onToggleFind,
}: {
  rightPanelOpen?: boolean;
  onCloseRightPanel?(): void;
  onToggleFind?(): void;
}) {
  const { toggleSidebar, closePanel } = useNarrowSidebar(rightPanelOpen, onCloseRightPanel);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (matchesShortcut(event, "b")) {
        closePanel();
        toggleSidebar();
      } else if (
        onToggleFind &&
        matchesShortcut(event, "k") &&
        !event.isComposing &&
        event.keyCode !== 229
      )
        onToggleFind();
      else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleSidebar, closePanel, onToggleFind]);
  return null;
}

/** Today's Interrupts, the sidebar's other marks, the sweep's tone and what runs while the sidebar is out of sight. */
function useHiddenSidebarDot(route: Route | undefined) {
  const body = useStore(watchStore, (state) => state.snapshot?.body ?? null);
  const progress = useStore(watchStore, (state) => state.progress);
  const tone = sweepSegment(body, progress, undefined, Date.now()).tone;
  const sweep = tone === "bad" ? "error" : tone === "warn" ? "warning" : undefined;
  const rows = useSidebarRows(body ?? undefined, route);
  const tones = sidebarTones(body ?? undefined, rows, Date.now());
  const running = rows.threadRows.reduce(
    (sum, { jobRunning, work }) => sum + (work?.length ?? (jobRunning ? 1 : 0)),
    0,
  );
  const interrupts = body ? countInterrupts(body.briefing) : 0;
  return { dot: statusDot(interrupts, sweep ? [...tones, sweep] : tones, running), running };
}

/**
 * The one sidebar toggle: at the end of the sidebar's part of the top row, or just after the window
 * controls while the sidebar is out of sight, where it carries the dot.
 */
export function SidebarToggle({
  rightPanelOpen = false,
  onCloseRightPanel,
  route,
}: {
  rightPanelOpen?: boolean;
  onCloseRightPanel?(): void;
  route?: Route;
} = {}) {
  const { closePanel } = useNarrowSidebar(rightPanelOpen, onCloseRightPanel);
  const { visible } = useSidebar();
  const { dot, running } = useHiddenSidebarDot(route);
  const name =
    !visible && running
      ? `Show sidebar · ${running} ${running === 1 ? "job" : "jobs"} running`
      : "Toggle sidebar";
  return (
    <SidebarTrigger
      onClick={closePanel}
      className="panel-toggle sidebar-toggle"
      aria-label={name}
      aria-controls="app-sidebar"
      aria-keyshortcuts={ariaShortcut("b")}
      title={`${name} (${shortcutLabel("b")})`}
    >
      <Icon name="panelLeft" />
      {!visible && dot && <StatusDotMark dot={dot} className="sidebar-toggle-dot" />}
    </SidebarTrigger>
  );
}
