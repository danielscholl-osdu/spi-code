---
name: factory-dashboard
description: Open the spi-code factory dashboard, a live read-only page of the beads (what waits on the maintainer, what is in flight or quiet, each epic, the backlog and how the factory is working), or report from its numbers. Use when asked for the factory dashboard, the bead board, what is waiting on me, what is stuck, what landed, how the backlog or an epic is doing, or how review and the models are performing.
---

# Factory dashboard

It reads this machine's beads and never writes to them. It is a view, not a gate: nothing in dispatch, review or landing depends on it. Run it from any worktree; it reads the main checkout's beads.

If the other machine may have moved work since the last sync, run `bd sync` first ("Beads" in `.agents/orchestration/rules.md`).

## Open it

```sh
node scripts/factory-dashboard.ts
```

It serves until stopped, so run it as a background command. It opens the browser and prints the address; give the maintainer the address and say how to stop it. **Refresh** on the page reads the beads again. Stop the command when they are done.

- **Work:** organised by epic. A line leads: how many checks and decisions wait on you, how many epics moved this week, how many are nearly done, and how many beads merged this week. Then the epics that moved this week, each with its own Waiting on you box (the asks that block it and its own), what sits claimed with no activity, and the most merged one in full with its ready beads; Stopped on you, idle epics where nothing else can move until you answer; Nearly done, idle epics with one or two ready or claimed beads left; Merged lately; and folded under Loose ends, every ask no epic box shows, claims outside those epics, other idle epics, and the beads in no epic. An ask is to check or to decide by its title. A claim with nothing recorded for a day reads idle.
- **Backlog:** every open bead that is not in flight, by state, epic, priority and age.
- **Insights:** eight weeks of landings, claim to landing, the share review sent back, beads opened against closed, each model's record, and gaps in the beads to tidy.

## Report from it

```sh
node scripts/factory-dashboard.ts --insights
```

The same numbers as JSON. Lead with what needs someone:

1. `mainBroken`: anything here comes first (`.agents/skills/stop-the-line/SKILL.md`).
2. `needsYou` entries with `holdsBeads` or `holdsEpics`, then `inFlight` entries with `quiet: true`. Read the bead with `bd show` before you call a claim abandoned. An open epic's `heldBy` lists the asks, in it or elsewhere, that hold it or one of its beads up; the page also counts an epic's own asks that hold nothing.
3. `weeks`, `models`, `risk` and `backlog`, when asked how the factory is working.
4. `recordsToCleanUp`: propose the fix; don't change a bead unless asked.

Say how many beads a number rests on, and what it cannot show:

- `medianHours` runs from claim to close. It is elapsed time, not effort.
- `sentBackShare` is read from how review comments open. It is close, not exact, and `reviewsRead` is how many beads had a verdict it could read.
- Models were given different work, so their rows are not a ranking.
- `null` means nothing was measured, never zero.
- The beads hold no history of stage labels and no usage, so there is no time in each stage and no cost. Say so rather than estimate.

## Keep it here

The repository is public and the beads are not. Never commit, push, upload or attach the page, a capture of it or its JSON. Tests and any capture that leaves this machine use the made-up beads in `scripts/fixtures/factory-dashboard/`.
