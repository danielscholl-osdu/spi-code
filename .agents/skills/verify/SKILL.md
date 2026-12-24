---
name: verify
description: Check a change to the spi-code window by using the real window, hidden, and trying to break it. Use before committing a change to what a place draws or does, when a bead's acceptance is about how something looks or reads, when preparing a maintainer checkpoint, or when asked to look at, screenshot or try the app.
---

# Verify a window change

`scripts/verify-window.mjs` runs the built window hidden, over a recorded sweep, with no host and no GitHub call. Use it as the operator would, then say what you saw. Tests and `scripts/check --quick` prove other things and still run.

## 1. Decide whether it applies

It applies when the diff reaches what the window draws: `apps/window/`, `packages/contracts/`, `packages/core/src/` or `packages/host/src/watch/`, which builds the sweep's view. Otherwise say "verify: nothing the window draws" in one line and stop.

It cannot show these. List any the diff touches under "Not verified"; none of them holds up a commit:

| Change | What proves it |
|---|---|
| The rest of the host, the sweep itself, tray, notifications, updates | unit tests, and the live run in "The design-change lane" of `.agents/orchestration/README.md` |
| A Copilot turn or a thread's stream | a live thread; the harness has no Copilot |
| Packaging, and Windows unless you are on it | CI's packaged smoke |

A reviewer runs it in their own copy of the worktree, never in the bead's.

## 2. Build and look

```bash
pnpm build && pnpm --filter @spi-code/window build && node scripts/watch-generated.mjs
node scripts/verify-window.mjs today/forks service/legal
node scripts/verify-window.mjs --fixture bad --dark --width 740 today/forks
```

Run the first line again after every edit. The harness refuses a window older than its source and fixtures older than theirs.

- **Places:** `today`, `today/forks`, `today/template`, `today/stack`, `today/releases`, `today/security`, `upstream`, `evidence`, `service/<name>`, `service/<name>/<tab>`. A place the window does not know fails the run.
- **Fixtures:** `busy` (the default), `calm` and `bad` are projected again from your code. `1106` is a committed sweep: a change in core or the host does not show in it.
- **Details:** what a row or a release month reads when it opens is recorded for `1106` only, in `fixtures/watch/inspect-1106.json`. Elsewhere the run prints "Not recorded" and the window draws its not-found state: list that under "Not verified".
- **`--fixture live`** draws the last sweep the installed app saved on this Mac, read-only. Those captures hold private alerts: never commit, attach or upload one.

Each line it prints is the page and tab on screen, then the capture's path. Open every capture and look at it: a clean run means only that nothing logged an error, crashed or scrolled sideways.

## 3. Use it

Write the steps in your scratch directory and pass them with `--script`. A script starts on Today, runs before any places on the command line, and shares their 60 seconds. Those places are drawn at the size the command asked for.

```js
export default async ({ click, key, type, size, text, shot, outgoing }) => {
  await click("Forks");
  await key("K", ["mod"]);                  // Cmd on a Mac, Ctrl on Windows
  await type("legal");
  await shot("find-legal");
  await key("Escape");
  await size(740);
  await shot("narrow");
  console.log(await text(".today-tabs"), outgoing); // links opened, text copied
};
```

- `click` and `hover` take a control's accessible name, text, placeholder or title, or a selector. They say when several share the name; use a selector then. The pointer stays there, so a hover popover stays open. `choose(name, option)` picks from a native select.
- `open(place)`, `reload()`, `until(condition)` and `showing()` do what they say. `evaluate(code)` runs an expression in the page: `evaluate("history.back()")` is Back, `evaluate("document.activeElement.outerHTML")` is where the focus is.
- `requests` lists what the window asked the host, and `send(type, payload, requestId)` answers one or pushes an event.

Walk the changed behaviour once the way it is meant to go. Then try what this change could plausibly break, at least three of:

- the quiet states: `calm`, `bad`, a count of none, a read that failed. Not read must never look like zero
- the longest name, a wrapped title, 740 px, dark
- the same click twice, Escape halfway, Back, a reload with it open
- keyboard only: reach it, open it, leave it, and see where focus lands
- the neighbours: another tab or place that draws the same component

Compare what the change touches with the design page `AGENTS.md` names for it. For a bead, CI's packaged capture is still the proof its reviewer judges.

## 4. Report

Put this in your reply, or in the bead's evidence note when there is a bead:

```
verify: <pass | fail> at <sha, or "uncommitted">
Walked: <place, fixture, width> -> <what happened>
Tried to break: <each attempt> -> <what happened>
Differs from the design: <surface: what the page says, what is drawn> | nothing
Not verified: <what the harness could not show>
```

Give the captures' paths. If the window did not build or start, give the error and stop: an unrun check is not a pass.

- **Your change is wrong:** say fail, fix it and run this again before you commit.
- **It was already wrong on `main`:** it does not hold up your commit. Name it in the report and follow "Follow-ups" in `.agents/skills/bead-review/SKILL.md`.

For a maintainer checkpoint, put the surfaces the bead names side by side on one page or image, and list only the differences and the questions, so the maintainer rules on those and does not have to hunt for them.
