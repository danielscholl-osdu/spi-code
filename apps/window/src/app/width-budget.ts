// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

export interface PaneWidths {
  readonly sidebar: number;
  readonly rightPanel: number;
}

/** The least width a page keeps, and a conversation beside its side panel. */
export const CENTRE_MINIMUM = 520;
export const CONVERSATION_MINIMUM = 480;
const PANEL_MINIMUM = 280;

export interface WidthBudgetInput {
  readonly windowWidth: number;
  readonly context?: "thread";
  readonly preferred?: Partial<PaneWidths>;
  /** The right panel takes everything but the conversation's least width. */
  readonly wide?: boolean;
  readonly open: {
    readonly sidebar: boolean;
    readonly rightPanel: boolean;
  };
}

export interface WidthBudget {
  readonly centre: { readonly width: number };
  readonly sidebar: {
    readonly width: number;
    readonly presentation: "inline" | "off-canvas" | "closed";
  };
  readonly rightPanel: {
    readonly width: number;
    readonly presentation: "inline" | "sheet" | "closed";
  };
}

function validateWidth(name: string, width: number, minimum: number, maximum = Infinity) {
  if (!Number.isFinite(width) || width < minimum || width > maximum) {
    throw new RangeError(`${name} width must be finite and between ${minimum} and ${maximum} px`);
  }
}

export function widthBudget({
  windowWidth,
  preferred,
  open: requested,
  context,
  wide,
}: WidthBudgetInput): WidthBudget {
  const open = { ...requested, rightPanel: context === "thread" && requested.rightPanel };
  validateWidth("Window", windowWidth, 740);
  const sidebar = preferred?.sidebar ?? 232;
  const rightPanel = preferred?.rightPanel ?? 400;
  validateWidth("Preferred sidebar", sidebar, 200, 320);
  validateWidth("Preferred right panel", rightPanel, PANEL_MINIMUM);

  const sidebarWidth = open.sidebar ? sidebar : 0;
  let sidebarPresentation: WidthBudget["sidebar"]["presentation"] = open.sidebar
    ? "inline"
    : "closed";
  let rightPresentation: WidthBudget["rightPanel"]["presentation"] = open.rightPanel
    ? "inline"
    : "closed";
  const available = windowWidth - sidebarWidth;
  let centreWidth = available;
  let rightWidth = 0;
  if (open.rightPanel) {
    if (available >= CONVERSATION_MINIMUM + PANEL_MINIMUM) {
      const most = available - CONVERSATION_MINIMUM;
      rightWidth = wide ? most : Math.min(rightPanel, most);
      centreWidth -= rightWidth;
    } else {
      rightPresentation = "sheet";
      rightWidth = Math.min(rightPanel, windowWidth - 48);
    }
  }
  if (available < CENTRE_MINIMUM && open.sidebar) {
    sidebarPresentation = "off-canvas";
    centreWidth = windowWidth;
  }
  return {
    centre: { width: centreWidth },
    sidebar: { width: sidebarWidth, presentation: sidebarPresentation },
    rightPanel: { width: rightWidth, presentation: rightPresentation },
  };
}
