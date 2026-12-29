// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type {
  RolloutBar,
  RolloutPage,
  RolloutPageCommand,
  RolloutPress,
} from "@spi-code/contracts";

export type ActButton = {
  look: "slide" | "primary" | "quiet";
  label: string;
  again?: boolean;
} & ({ command: RolloutPageCommand } | { url: string } | { off: true });

/** What the top right of the card holds: words, an Undo, and what can be pressed. */
export type Act = {
  words?: string;
  undo?: NonNullable<RolloutPage["undo"]>;
  buttons: ActButton[];
};

export const sameServices = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((service) => b.includes(service));

function approval(page: RolloutPage, bars: readonly RolloutBar[], label: string): ActButton[] {
  const pulls = bars.flatMap(({ repo, pr }) =>
    pr ? [{ repo, number: pr.number, head: pr.head }] : [],
  );
  if (pulls.length === 0 || pulls.length < bars.length) return [];
  return [{ look: "slide", label, command: { type: "approve", target: page.target.sha, pulls } }];
}

function pressed(
  page: RolloutPage,
  bar: RolloutBar,
  press: RolloutPress,
  look: ActButton["look"] = "primary",
): ActButton[] {
  const { verb, label, on, off, url } = press;
  if (verb === "open") return url ? [{ look: "quiet", label, url }] : [];
  if (!page.sends) return [];
  if (off) return [{ look, label, off }];
  if (verb === "approve") return approval(page, [bar], label);
  return [
    {
      look,
      label,
      ...(verb === "rerun" ? { again: true } : {}),
      command: { type: verb, target: page.target.sha, repo: bar.repo, ...(on ? { on } : {}) },
    },
  ];
}

/** The one place to act, for what is selected. */
export function actOf(page: RolloutPage, selected: readonly string[]): Act {
  const { sends, undo, approving, approve, next } = page;
  if (sends && undo) return { words: undo.label, undo, buttons: [] };
  if (approving) return { words: `Approving ${approving.done} of ${approving.total}`, buttons: [] };
  const bars = page.bars.filter(({ service }) => selected.includes(service));
  const [bar] = bars;
  if (sends && approve && sameServices(selected, approve.services))
    return { buttons: approval(page, bars, approve.label) };
  if (bar) return { buttons: bars.length === 1 && bar.press ? pressed(page, bar, bar.press) : [] };
  const first = next && page.bars.find(({ service }) => service === next.service);
  const byHand = first ? pressed(page, first, next.press, page.ready ? "quiet" : "primary") : [];
  return {
    buttons:
      sends && page.ready
        ? [
            ...byHand,
            {
              look: "primary",
              label: "Start Auto",
              command: { type: "auto", target: page.target.sha, on: true },
            },
          ]
        : byHand,
  };
}

/** Whether core still offers every pull request an act approves, each at the head it showed. */
export function stillOffered(page: RolloutPage, act: Act): boolean {
  return act.buttons.every((button) => {
    if (!("command" in button) || button.command.type !== "approve") return true;
    const { target, pulls } = button.command;
    return (
      target === page.target.sha &&
      pulls.every(({ repo, number, head }) => {
        const bar = page.bars.find((other) => other.repo === repo);
        return (
          bar?.pr?.number === number &&
          bar.pr.head === head &&
          (page.approve?.services.includes(bar.service) ||
            (bar.press?.verb === "approve" && !bar.press.off))
        );
      })
    );
  });
}

const pullsOf = (button: ActButton) =>
  "command" in button && button.command.type === "approve" ? button.command.pulls : [];

/** Whether an act only approves, and only forks the approval before it was for. */
export function narrows(before: Act, act: Act): boolean {
  const repos = before.buttons.flatMap(pullsOf).map(({ repo }) => repo);
  return act.buttons.every((button) => {
    const pulls = pullsOf(button);
    return pulls.length > 0 && pulls.every(({ repo }) => repos.includes(repo));
  });
}

/**
 * A held act as it is now, or undefined once it can no longer be what it says. An approval keeps
 * the pull requests it showed. `auto` is the switch it was drawn under, which decides whether an
 * approval also merges.
 */
export function stillAct(
  page: RolloutPage,
  act: Act,
  auto: RolloutPage["auto"] | false,
): Act | undefined {
  const buttons = act.buttons.flatMap((button): ActButton[] => {
    if (!("command" in button)) return [button];
    if (!page.sends) return [];
    const { command } = button;
    if (command.type === "approve")
      return auto && (auto.on !== page.auto.on || auto.stopped !== page.auto.stopped)
        ? []
        : [button];
    if (command.type === "auto" || command.type === "undo") return [button];
    const press = page.bars.find(({ repo }) => repo === command.repo)?.press;
    return press?.on && press.verb === command.type && !press.off
      ? [{ ...button, command: { ...command, on: press.on } }]
      : [button];
  });
  return buttons.length === act.buttons.length ? { ...act, buttons } : undefined;
}
