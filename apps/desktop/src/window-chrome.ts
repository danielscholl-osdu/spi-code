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

import type { BrowserWindowConstructorOptions, TitleBarOverlayOptions } from "electron";

/** Height of the window's integrated title bar; apps/window/src/style.css draws its row at the same height. */
export const TITLEBAR_HEIGHT = 44;
const MACOS_WINDOW_BUTTON_RADIUS = 7;
const TITLEBAR_COLOR = "#01000000"; // #00000000 does not work correctly on Linux
const TITLEBAR_LIGHT_SYMBOL_COLOR = "#1f2937";
const TITLEBAR_DARK_SYMBOL_COLOR = "#f8fafc";

/** The narrowest window where Today's flow and tab row each fit on one line beside the default sidebar. */
export const DEFAULT_WINDOW_SIZE = { width: 1240, height: 840 } as const;

/** The size a window first opens at, held inside the screen's work area. */
export function openingWindowSize(workArea: { width: number; height: number }) {
  return {
    width: Math.min(DEFAULT_WINDOW_SIZE.width, workArea.width),
    height: Math.min(DEFAULT_WINDOW_SIZE.height, workArea.height),
  };
}

export type WindowTitleBarOptions = Pick<
  BrowserWindowConstructorOptions,
  "titleBarOverlay" | "titleBarStyle" | "trafficLightPosition"
>;

/** macOS keeps its traffic lights inset in the title bar; Windows draws its caption buttons over it. */
export function windowTitleBarOptions(
  shouldUseDarkColors: boolean,
  platform: NodeJS.Platform,
): WindowTitleBarOptions {
  if (platform === "darwin") {
    return {
      titleBarStyle: "hiddenInset",
      trafficLightPosition: { x: 16, y: TITLEBAR_HEIGHT / 2 - MACOS_WINDOW_BUTTON_RADIUS },
    };
  }
  return {
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: TITLEBAR_COLOR,
      height: TITLEBAR_HEIGHT,
      symbolColor: shouldUseDarkColors ? TITLEBAR_DARK_SYMBOL_COLOR : TITLEBAR_LIGHT_SYMBOL_COLOR,
    },
  };
}

export const WINDOW_APPEARANCE_CHANNEL = "window:appearance";

type AppearanceEvent = { sender: unknown; senderFrame: unknown };

/** Redraws the Windows caption symbols in the theme the window's renderer shows, until the window closes. */
export function bindTitleBarAppearance(
  ipc: {
    handle(channel: string, listener: (event: AppearanceEvent, theme: unknown) => boolean): void;
    removeHandler(channel: string): void;
  },
  window: {
    readonly webContents: { readonly mainFrame: unknown };
    isDestroyed(): boolean;
    once(event: "closed", listener: () => void): unknown;
    setTitleBarOverlay(options: TitleBarOverlayOptions): void;
  },
  platform: NodeJS.Platform,
): () => void {
  const contents = window.webContents;
  ipc.handle(WINDOW_APPEARANCE_CHANNEL, (event, theme) => {
    if (window.isDestroyed()) return false;
    if (event.sender !== contents || event.senderFrame !== contents.mainFrame) return false;
    if (theme !== "light" && theme !== "dark") return false;
    const { titleBarOverlay } = windowTitleBarOptions(theme === "dark", platform);
    if (typeof titleBarOverlay !== "object") return false;
    window.setTitleBarOverlay(titleBarOverlay);
    return true;
  });
  let bound = true;
  const dispose = () => {
    if (!bound) return;
    bound = false;
    ipc.removeHandler(WINDOW_APPEARANCE_CHANNEL);
  };
  window.once("closed", dispose);
  return dispose;
}
