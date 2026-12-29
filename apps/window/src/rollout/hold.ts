// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutBar, RolloutPage } from "@spi-code/contracts";
import { useRef, useState } from "react";
import { type Act, type ActButton, actOf, narrows, stillAct, stillOffered } from "./act.js";
import { sendRollout } from "./command.js";

/** One set of forks, as the bars mark them, the facts tell them and the control acts on them. */
type Shown = { selected: readonly string[]; bars: RolloutBar[]; act: Act };
/** Kept while the pointer or the focus is on the control; with no act, one is not to appear there. */
type Held = {
  selected: readonly string[];
  act?: Act | undefined;
  /** What took a dropped approval's place does something else: drawn, and not to be pressed. */
  off?: boolean;
  /** The person's own selection then, which only they change. */
  own: string;
  auto: RolloutPage["auto"];
};

const barsIn = (page: RolloutPage, selected: readonly string[]) =>
  page.bars.filter(({ service }) => selected.includes(service));

/**
 * What the card shows of the forks chosen. While the pointer or the focus is on the control a read
 * changes neither it nor the forks it is for, unless core no longer offers one of the approvals it
 * holds: then core's offer now takes its place, off if it does anything else. A slide freezes both
 * until it ends. After a press, or once Undo or the approving count takes the control's place, no
 * control comes back until both have left.
 */
export function useHold(page: RolloutPage, picked: readonly string[] | null) {
  const [on, setOn] = useState({ pointer: false, focus: false });
  const [held, setHeld] = useState<Held | null>(null);
  const [slide, setSlide] = useState<RolloutBar[] | null>(null);
  /** The forks a press was for, marked until its Undo and its approvals are over. */
  const [sent, setSent] = useState<{ for: readonly string[]; own: string; at: RolloutPage } | null>(
    null,
  );
  // A slide sends with what it closed over as it began, some reads ago.
  const latest = useRef(page);
  latest.current = page;
  const own = picked?.join() ?? "";
  const going = Boolean((page.sends && page.undo) || page.approving);

  const inside = on.pointer || on.focus || slide !== null;
  const follows = sent?.own === own && going;
  if (sent && !follows && (sent.own !== own || sent.at !== page)) setSent(null);
  const selected = follows ? sent.for : (picked ?? page.selected);
  const live: Shown = { selected, bars: barsIn(page, selected), act: actOf(page, selected) };
  const offers = !going && live.act.buttons.length > 0;
  const hold = (): Held => ({
    selected,
    ...(offers ? { act: live.act } : {}),
    own,
    auto: page.auto,
  });

  let shown = live;
  if (held && !inside) setHeld(null);
  else if (held && !slide && !held.off && held.own !== own) setHeld(hold());
  else if (held?.act && !slide && !stillOffered(page, held.act)) {
    const next = hold();
    const off = next.act && !narrows(held.act, next.act);
    setHeld(off ? { ...next, act: undefined, off } : next);
  } else if (held?.act) {
    const bars = slide ?? barsIn(page, held.selected);
    const act = going ? undefined : stillAct(page, held.act, !slide && held.auto);
    if (act) shown = { selected: held.selected, bars, act };
    else {
      setHeld({ ...held, act: undefined });
      setSlide(null);
    }
  } else if (held) {
    const drawn = held.off ? live.act.buttons : [];
    const buttons = drawn.map(
      ({ look, label, again }): ActButton => ({
        look,
        label,
        ...(again ? { again } : {}),
        off: true,
      }),
    );
    shown = { ...live, act: { ...live.act, buttons } };
  }

  return {
    ...shown,
    inside,
    enter(by: "pointer" | "focus") {
      if (!inside) setHeld(hold());
      setOn((was) => ({ ...was, [by]: true }));
    },
    leave: (by: "pointer" | "focus") => setOn((was) => ({ ...was, [by]: false })),
    startSlide() {
      setHeld({ selected: shown.selected, act: shown.act, own, auto: page.auto });
      setSlide(shown.bars);
    },
    endSlide: () => setSlide(null),
    send(button: ActButton) {
      if (!("command" in button)) return;
      setHeld((was) => was && { ...was, act: undefined });
      setSlide(null);
      setSent({ for: shown.selected, own, at: latest.current });
      sendRollout(button.command);
    },
  };
}
