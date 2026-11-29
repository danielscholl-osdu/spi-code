// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

export interface RailBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface RailLane {
  cells: RailBox[];
  arrows: RailBox[];
}

/** Today's flow at the narrowest centre, measured in the page: every drawn arrowhead and line. */
export interface RailProbe {
  flow: RailBox;
  sideways: { flow: number; centre: number };
  stations: RailLane;
  doors: RailLane;
  rail: RailBox | null;
  turn: RailBox | null;
  main: RailBox;
  environment: RailBox;
  right: RailBox[];
  down: RailBox[];
}

export const FLOW_BOXES = [
  "upstream",
  "sync",
  "integration",
  "template",
  "release",
  "dependabot",
  "other",
  "main",
  "environment",
] as const;
export type FlowBox = (typeof FLOW_BOXES)[number];
export type FlowBoxes = Record<FlowBox, RailBox | null>;
export interface FlowCellProbe {
  box: RailBox | null;
  label: RailBox | null;
  value: RailBox | null;
  tile: RailBox | null;
  sub: RailBox | null;
  more: RailBox | null;
  gap: RailBox | null;
  present: readonly ("sub" | "more" | "gap")[];
  overflow?: readonly ("label" | "value" | "tile" | "sub" | "more" | "gap")[];
}
export type FlowCellProbes = Record<FlowBox, FlowCellProbe | null>;

const SLACK = 1.5;
const middle = (box: RailBox) => (box.top + box.bottom) / 2;
const centre = (box: RailBox) => (box.left + box.right) / 2;
const overlaps = (a: RailBox, b: RailBox) =>
  a.left < b.right - SLACK &&
  b.left < a.right - SLACK &&
  a.top < b.bottom - SLACK &&
  b.top < a.bottom - SLACK;
const round = (box: RailBox) =>
  `${Math.round(box.left)},${Math.round(box.top)}-${Math.round(box.right)},${Math.round(box.bottom)}`;

/** Fails missing named boxes first, then any state-dependent size or overlap. */
export function flowBoxFaults(clean: FlowBoxes, busy: FlowBoxes): string[] {
  const faults = FLOW_BOXES.flatMap((name) => [
    ...(clean[name] ? [] : [`clean is missing the ${name} box`]),
    ...(busy[name] ? [] : [`busy is missing the ${name} box`]),
  ]);
  if (faults.length) return faults;
  for (const name of FLOW_BOXES) {
    const before = clean[name] as RailBox;
    const after = busy[name] as RailBox;
    if (
      Math.abs(before.right - before.left - (after.right - after.left)) > SLACK ||
      Math.abs(before.bottom - before.top - (after.bottom - after.top)) > SLACK
    )
      faults.push(`${name} changes from ${round(before)} to ${round(after)}`);
  }
  for (const boxes of [clean, busy]) {
    for (let at = 0; at < FLOW_BOXES.length; at += 1) {
      for (let next = at + 1; next < FLOW_BOXES.length; next += 1) {
        const one = FLOW_BOXES[at] as FlowBox;
        const two = FLOW_BOXES[next] as FlowBox;
        if (overlaps(boxes[one] as RailBox, boxes[two] as RailBox))
          faults.push(`${one} overlaps ${two}`);
      }
    }
  }
  return faults;
}

const inside = (outer: RailBox, inner: RailBox) =>
  inner.left >= outer.left - SLACK &&
  inner.top >= outer.top - SLACK &&
  inner.right <= outer.right + SLACK &&
  inner.bottom <= outer.bottom + SLACK;

/** Fails hidden, overflowed or overlapping contents, including a box changed to visibility:hidden. */
export function flowContentFaults(probe: FlowCellProbes): string[] {
  const faults: string[] = [];
  for (const id of FLOW_BOXES) {
    const cell = probe[id];
    if (!cell) {
      faults.push(`missing the ${id} cell`);
      continue;
    }
    for (const part of ["box", "label", "value", "tile"] as const) {
      const drawn = cell[part];
      if (!drawn) {
        faults.push(`${id} hides its ${part}`);
        continue;
      }
      if (part !== "box" && cell.box && !inside(cell.box, drawn))
        faults.push(`${id}'s ${part} at ${round(drawn)} is outside ${round(cell.box)}`);
    }
    for (const part of cell.overflow ?? []) faults.push(`${id}'s ${part} overflows its box`);
    for (const part of ["sub", "more", "gap"] as const) {
      if (!cell.present.includes(part)) continue;
      const drawn = cell[part];
      if (!drawn) {
        faults.push(`${id} hides its ${part}`);
        continue;
      }
      if (cell.box && !inside(cell.box, drawn))
        faults.push(`${id}'s ${part} at ${round(drawn)} is outside ${round(cell.box)}`);
    }
  }
  for (let at = 0; at < FLOW_BOXES.length; at += 1) {
    for (let next = at + 1; next < FLOW_BOXES.length; next += 1) {
      const one = FLOW_BOXES[at] as FlowBox;
      const two = FLOW_BOXES[next] as FlowBox;
      const left = probe[one]?.label;
      const right = probe[two]?.label;
      if (left && right && overlaps(left, right)) faults.push(`${one} label overlaps ${two} label`);
    }
  }
  return faults;
}

/** The nearest and the farthest an arrowhead may stop from the box it points at. */
const NEAR = 1;
const SHORT = 12;

/** One head between two boxes, stopping short of the second one's border. */
function headFaults(name: string, heads: RailBox[], from: RailBox, to: RailBox): string[] {
  const between = heads.filter(
    (head) =>
      head.left >= from.right - SLACK &&
      head.left < to.left + SLACK &&
      middle(head) > from.top &&
      middle(head) < from.bottom,
  );
  if (between.length !== 1) return [`${between.length} → from ${name}, not one`];
  return between.flatMap((head) => {
    const faults: string[] = [];
    if (Math.abs(middle(head) - middle(from)) > 4 || Math.abs(middle(head) - middle(to)) > 4)
      faults.push(
        `the → from ${name} at ${round(head)} is not level with ${round(from)} and ${round(to)}`,
      );
    if (head.right > to.left)
      faults.push(
        `the → from ${name} at ${round(head)} crosses the next box's border ${Math.round(to.left)}`,
      );
    else if (to.left - head.right < NEAR)
      faults.push(
        `the → from ${name} at ${round(head)} touches the next box's border ${Math.round(to.left)}`,
      );
    if (to.left - head.right > SHORT)
      faults.push(
        `the → from ${name} at ${round(head)} stops far from the next box's border ${Math.round(to.left)}`,
      );
    return faults;
  });
}

/** Every arrowhead along the stations and into Main and Environment stops short of the next box. */
export function mainArrowFaults(
  probe: Pick<RailProbe, "main" | "environment" | "right" | "rail" | "stations" | "doors">,
): string[] {
  const { main, environment, stations, doors } = probe;
  const faults = headFaults("Main to Environment", probe.right, main, environment);
  if (stations.cells.length !== 3)
    faults.push(`${stations.cells.length} stations are drawn, not three`);
  stations.cells.forEach((cell, at) => {
    const next = stations.cells[at + 1];
    if (next) faults.push(...headFaults(`station ${at + 1}`, stations.arrows, cell, next));
  });
  if (!probe.rail)
    for (const [name, lane] of [
      ["stations", stations],
      ["doors", doors],
    ] as const) {
      const end = Math.max(...lane.cells.map(({ right }) => right));
      const ends = lane.arrows.filter(({ left }) => left >= end - SLACK);
      if (ends.length !== 1)
        faults.push(`the ${name} lane ends in ${ends.length} → at its right end`);
      for (const head of ends)
        if (head.right > main.left)
          faults.push(
            `the ${name} lane's → at ${round(head)} crosses Main's border ${Math.round(main.left)}`,
          );
        else if (main.left - head.right < NEAR)
          faults.push(
            `the ${name} lane's → at ${round(head)} touches Main's border ${Math.round(main.left)}`,
          );
    }
  return faults;
}

/** What the restacked flow draws wrong; empty when it lands on Main by one rail. */
export function railFaults(probe: RailProbe): string[] {
  const faults: string[] = [];
  const { rail, turn, main } = probe;
  if (probe.sideways.flow > 0) faults.push(`the flow scrolls ${probe.sideways.flow}px sideways`);
  if (probe.sideways.centre > 0)
    faults.push(`the centre scrolls ${probe.sideways.centre}px sideways`);
  if (!rail) faults.push("no rail is drawn");
  else {
    const cellsRight = Math.max(
      ...[...probe.stations.cells, ...probe.doors.cells].map((b) => b.right),
    );
    if (rail.left < cellsRight || probe.flow.right - rail.right > 16)
      faults.push(`the rail at ${round(rail)} is not down the right edge of ${round(probe.flow)}`);
  }
  for (const [name, lane] of [
    ["stations", probe.stations],
    ["doors", probe.doors],
  ] as const) {
    const end = Math.max(...lane.cells.map((box) => box.right));
    const ends = lane.arrows.filter((arrow) => arrow.left >= end - SLACK);
    if (ends.length !== 1) {
      faults.push(`the ${name} lane ends in ${ends.length} → at its right end`);
      continue;
    }
    const [arrow] = ends as [RailBox];
    if (rail && (arrow.right < rail.left - 4 || arrow.right > rail.right + SLACK))
      faults.push(`the ${name} lane's → at ${round(arrow)} does not reach the rail`);
    if (rail && (middle(arrow) < rail.top || middle(arrow) > rail.bottom))
      faults.push(`the ${name} lane's → at ${round(arrow)} is beside no rail`);
  }
  if (!turn) faults.push("the rail does not turn along the bottom");
  else if (rail && (Math.abs(turn.right - rail.right) > 2 || Math.abs(turn.top - rail.bottom) > 2))
    faults.push(`the turn at ${round(turn)} does not meet the rail at ${round(rail)}`);
  if (probe.down.length !== 1) faults.push(`${probe.down.length} ↓ in the flow, not one`);
  for (const drop of probe.down) {
    const doorsBottom = Math.max(...probe.doors.cells.map((box) => box.bottom));
    if (
      centre(drop) < main.left ||
      centre(drop) > main.right ||
      drop.bottom > main.top ||
      drop.bottom < main.top - 8
    )
      faults.push(`the ↓ at ${round(drop)} does not land on Main at ${round(main)}`);
    if (drop.top < doorsBottom - SLACK)
      faults.push(
        `the ↓ at ${round(drop)} starts above the doors' bottom ${Math.round(doorsBottom)}`,
      );
    if (turn && (drop.top > turn.bottom || drop.right < turn.left))
      faults.push(`the ↓ at ${round(drop)} is not fed by the turn at ${round(turn)}`);
  }
  faults.push(...mainArrowFaults(probe));
  for (const arrow of [...probe.right, ...probe.down])
    for (const door of probe.doors.cells)
      if (overlaps(arrow, door))
        faults.push(`an arrow at ${round(arrow)} lies under the door at ${round(door)}`);
  return faults;
}

interface PaintedElement {
  getClientRects(): { length: number };
  getBoundingClientRect(): { width: number };
  parentElement: PaintedElement | null;
  ownerDocument: {
    defaultView: {
      getComputedStyle(element: PaintedElement): { visibility: string; opacity: string };
    } | null;
  };
}

/** Runs in the page: whether an element is drawn, not hidden by visibility or by its own or an ancestor's opacity. */
export function painted(element: PaintedElement | null): boolean {
  const view = element?.ownerDocument.defaultView;
  if (!element || !view) return false;
  if (element.getClientRects().length === 0 || element.getBoundingClientRect().width <= 0)
    return false;
  if (view.getComputedStyle(element).visibility !== "visible") return false;
  for (let node: PaintedElement | null = element; node; node = node.parentElement)
    if (Number(view.getComputedStyle(node).opacity) === 0) return false;
  return true;
}

interface StrokedElement {
  ownerDocument: {
    defaultView: {
      getComputedStyle(element: StrokedElement): {
        borderRightWidth: string;
        borderRightStyle: string;
        borderRightColor: string;
      };
    } | null;
  };
}

/** Runs in the page: whether an arrowhead's stroke, the right border every head draws, can be seen. */
export function stroked(element: StrokedElement | null): boolean {
  const style = element?.ownerDocument.defaultView?.getComputedStyle(element);
  if (style?.borderRightStyle !== "solid") return false;
  if (!(Number.parseFloat(style.borderRightWidth) > 0)) return false;
  if (style.borderRightColor === "transparent") return false;
  const alpha = /(?:\/|^rgba\(.*,)\s*([\d.]+%?)\s*\)$/.exec(style.borderRightColor)?.[1];
  return alpha === undefined || Number.parseFloat(alpha) > 0;
}

/** Runs in the page: measures the flow for railFaults. */
export const railProbeScript = `(() => {
  const box = (element) => { const { left, top, right, bottom } = element.getBoundingClientRect(); return { left, top, right, bottom }; };
  const shown = ${painted.toString()};
  const stroke = ${stroked.toString()};
  const drawn = (head) => shown(head) && stroke(head);
  const flow = document.querySelector(".today .fleet-flow");
  const heads = (root) => [...root.querySelectorAll(".fleet-track > .fleet-arrow")].filter(drawn).map(box);
  const drops = [...flow.querySelectorAll(".fleet-down")].flatMap(stem => {
    const head = stem.querySelector(":scope > .fleet-arrow");
    if (!shown(stem) || !drawn(head)) return [];
    const [line, tip] = [box(stem), box(head)];
    return [{ left: Math.min(line.left, tip.left), top: line.top, right: Math.max(line.right, tip.right), bottom: Math.max(line.bottom, tip.bottom) }];
  });
  const lane = (selector) => {
    const root = flow.querySelector(selector);
    return { cells: [...root.querySelectorAll(".fleet-cell")].map(box), arrows: heads(root) };
  };
  const line = (selector) => { const element = flow.querySelector(selector); return shown(element) ? box(element) : null; };
  const [main, environment] = [...flow.querySelectorAll(".fleet-dest > .fleet-slot > .fleet-cellwrap > .fleet-cell")].map(box);
  const scroller = document.querySelector(".today-frame").closest(".centre-body > *");
  return {
    flow: box(flow),
    sideways: { flow: flow.scrollWidth - flow.clientWidth, centre: scroller.scrollWidth - scroller.clientWidth },
    stations: lane(".fleet-lane--stations"),
    doors: lane(".fleet-lane--doors"),
    rail: line(".fleet-rail"),
    turn: line(".fleet-turn"),
    main,
    environment,
    right: heads(flow),
    down: drops,
  };
})()`;

/** Runs in the page: every named flow cell, including a null when a box is missing. */
export const flowBoxProbeScript = `(() => {
  const shown = ${painted.toString()};
  const box = (element) => element && shown(element) ? (() => {
    const { left, top, right, bottom } = element.getBoundingClientRect();
    return { left, top, right, bottom };
  })() : null;
  return Object.fromEntries(${JSON.stringify(FLOW_BOXES)}.map(id =>
    [id, box(document.querySelector(\`.today .fleet-cell[data-station="\${id}"], .today .fleet-cell[data-door="\${id}"]\`))]));
})()`;

/** Runs in the page: each named cell's own identity, box, label, value and tile. */
export const flowContentProbeScript = `(() => {
  const box = (element) => element && shown(element) ? (() => {
    const { left, top, right, bottom } = element.getBoundingClientRect();
    return { left, top, right, bottom };
  })() : null;
  const text = (element) => {
    const drawn = box(element);
    if (!drawn) return null;
    const range = document.createRange();
    range.selectNodeContents(element);
    const { left, top, right, bottom } = range.getBoundingClientRect();
    return { left, top, right, bottom };
  };
  const shown = ${painted.toString()};
  return Object.fromEntries(${JSON.stringify(FLOW_BOXES)}.map(id => {
    const cell = document.querySelector(\`.today .fleet-cell[data-station="\${id}"], .today .fleet-cell[data-door="\${id}"]\`);
    const detail = (selector) => cell?.querySelector(selector);
    const sub = detail(".fleet-sub");
    const more = detail(".fleet-more");
    const gap = detail(".today-gap");
    return [id, cell ? {
      box: box(cell),
      label: box(cell.querySelector(".fleet-label")),
      value: text(cell.querySelector(".fleet-value")),
      tile: box(cell.querySelector(".today-tile")),
      sub: text(sub),
      more: text(more),
      gap: box(gap),
      present: [
        ...(sub ? ["sub"] : []),
        ...(more ? ["more"] : []),
        ...(gap ? ["gap"] : [])
      ]
    } : null];
  }));
})()`;

/** Runs in the page: the .fleet element's own width, not its centre or bordered flow. */
export const flowWidthProbeScript = `document.querySelector(".today .fleet").getBoundingClientRect().width`;
