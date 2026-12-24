---
name: verify
description: Check a change to the spi-code window by using the real window, hidden, and trying to break it. Use before committing a change to what a place draws or does, when a bead's acceptance is about how something looks or reads, when preparing a maintainer checkpoint, or when asked to look at, screenshot or try the app.
---

# Verify a window change

`scripts/verify-window.mjs` runs the built window hidden, over a recorded sweep, with no host and no GitHub call. Use it as the operator would, then say what you saw. Tests and `scripts/check --quick` prove other things and still run.

## 1. Decide whether it applies

Look at the diff. Stop here, and say "verify: nothing the window draws" in one line, when it reaches neither `apps/window/`, `packages/contracts/` nor the parts of `packages/core/` that project the briefing.

It cannot show these. Name them as not verified and use what the table says:

| Change | Use |
|---|---|
| Host, sweep, tray, notifications, updates | the unit tests, then the live run in "The design-change lane" of `.agents/orchestration/README.md` |
| A Copilot turn or a thread's stream | a live thread; the harness has no Copilot |
| Packaging, Windows | CI's packaged smoke |

## 2. Build and look

```bash
pnpm build && pnpm --filter @spi-code/window build
node scripts/watch-generated.mjs        # once per worktree, and after a core change
node scripts/verify-window.mjs today/forks service/legal
node scripts/verify-window.mjs --fixture bad --dark --width 740 today/forks
```

A change in core reaches the fixtures only through `scripts/watch-generated.mjs`. That covers calm, busy and bad; the 1106 fixture is committed, and "This machine" in `.agents/orchestration/rules.md` says how to regenerate it.

Each line it prints is the page and tab on screen, then the capture's path. A misspelled place shows Today, so read the name. Open every capture and look at it. A run fails on a console error, a renderer crash or a page that scrolls sideways.

`--fixture live` draws the last sweep the installed app saved on this Mac, read-only. Those captures hold private alerts: never commit, attach or upload one.

## 3. Use it

Write the steps in your scratch directory and pass them with `--script`:

```js
export default async ({ click, key, type, size, text, shot, outgoing }) => {
  await click("Forks");                     // the name on screen, or a selector
  await key("K", ["meta"]);
  await type("legal");
  await shot("find-legal");
  await key("Escape");
  await size(740);
  await shot("narrow");
  console.log(await text(".today-tabs"), outgoing); // links opened, text copied
};
```

`requests` lists what the window asked the host, and `send` answers or pushes any host message. The pointer stays where it last clicked, so a hover popover there stays open.

Walk the changed behaviour once the way it is meant to go. Then try what this change could plausibly break, at least three of:

- the quiet states: `--fixture calm`, `bad`, a count of none, a read that failed. Not read must never look like zero
- the longest name, a wrapped title, 740 px, dark
- the same click twice, Escape halfway, Back, a reload with it open
- keyboard only: reach it, open it, leave it, and see where focus lands
- the neighbours: another tab or place that draws the same component

Compare what the change touches with the design page `AGENTS.md` names for it.

## 4. Report

Put this in your reply, or in the bead's evidence note when there is a bead:

```
verify: <pass | fail> at <sha, or "uncommitted">
Walked: <place, fixture, width> -> <what happened>
Tried to break: <each attempt> -> <what happened>
Differs from the design: <surface: what the page says, what is drawn> | nothing
Not verified: <what the harness could not show>
```

Give the captures' paths. Say fail when anything is wrong, even if it was wrong before your change, and say which. If the window did not build or start, give the error and stop: an unrun check is not a pass.

For a maintainer checkpoint, make one contact sheet of the surfaces the bead names and list only the differences and the questions, so the maintainer rules on those and does not have to hunt for them.
