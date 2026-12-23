# Environment: who has it, and for how long

The Environment place's design, settled on 2026-11-18 and redrawn for the Stack tab on 2026-12-23. Its mock is `spi-code-stack.html` beside this page, which replaces `spi-code-environment.html` wherever they differ. This page wins over both mocks, and for the Environment place over the window layout, the window design and the visual design. It replaces PS-09's description of the Environment place's tiles, timeline and quiet list.

## What the place answers

1. Is the shared environment in use, idle or in maintenance, and for how long.
2. Which forks borrowed it, when, and how it went.
3. When Refresh, Reset, Upgrade and Smoke run, and how their runs went.
4. How long each maintenance hold lasted.

The sidebar does not change: it shows green or in maintenance, never in use.

## Place title

The stack repository's name (`osdu-spi-stack`) starts Stack's first line, with a small dot in the repository's tone only when it is not fine, then the running version in muted ink (`v2.5.0`), in every state, once core reads it. The name opens the repository menu. Its links come first; under a divider after them, its facts block holds the repository's line, its sections and their lines, and its note, and a line opens its own popover in place of the menu. [Today's tabs](spi-code-today-tabs.md#the-repository-menu), decision 30, owns the menu.

The rest of the line, at its right edge, is one group: the state chip, `Up 98%`, then `Last reset 4 d`. When the pane is too narrow for both, the group wraps under the name, aligned left.

## Status line

The state chip holds the state and its length, and inside it, after a dot, only what the timeline cannot show. Times follow [the one clock](spi-code-service-home.md#one-clock).

| State | When | Chip |
|---|---|---|
| In maintenance | a hold is open | `In maintenance 2 min · Upgrade v2.6.0 at provision` while a run is in flight, naming the run and its current step (`queued` or `waiting` before it starts); `In maintenance 1 d 4 h` alone otherwise, because the Blocked row below names what failed and the step |
| In use | a fork deployment to the lane is in progress | `In use 1 h 21 min · legal, search`; each name opens its live borrow |
| Usage unknown | no borrow in progress and a fork's deployments were not read | `Usage unknown · legal, file not read`, or a count above three (`5 forks not read`); never "n of m" |
| Idle | otherwise | `Idle 3 h 12 min`; with no known last borrow, `Idle` and no length |

The order of the rows is the precedence. The length is the state's own: in use is the contiguous in-use stretch ending now, across forks; idle is the time since the last borrow ended; in maintenance is the open hold's length. A length never reads `60 min`: it is rounded to whole minutes before it is split, so 10 h 59.6 min reads `11 h`.

`Up 98%` is the share of the last 21 days the environment was out of maintenance. Its tooltip reads `Out of maintenance 98% of the last 21 d ·` and then the holds over an hour and their total. A day of holds not read shows `Up` with the not-read triangle and no figure, and the tooltip says which day.

`Last reset 4 d` is the newest finished reset's age (`today` within a day). It turns amber after 7 days, since the reset is weekly, and a failed last reset reads `Last reset failed 4 d` in red. Its tooltip gives the reset's time and result. It is absent until core reads `env-reset.yml`.

The last borrow and the newest smoke are not repeated here: the fork rows and the Smoke lane show them. Stack draws no line of osdu-spi-stack's issue, pull request, Dependabot or alert counts. The tab chip, the table and the repository menu carry them, and a list that was not read says so in the table.

"Idle" means no fork deploying. A fork's deployment ending is not its Restore step, so a fork can still be proving while the place says Idle. EV-08 lane events replace this reading when they exist.

## The table

Under the first line, before the timeline, comes one table in Overview's form, with its sections in Overview's order: Blocked, To do, pending, Backlog. It holds the environment's own items and osdu-spi-stack's pull requests and issues, each once, and nothing else: the place's own reading items are not drawn beside it, and the table has no heading, because the first line already names the repository. With nothing open it says `Nothing open: no pull requests or issues.` When the only open work is issues that carry no item, the table is one small muted line, `No pull requests · 1 issue`, whose count is a pill that opens the repository's issues on GitHub.

- **Each row takes core's section.** An item core calls blocked sits under Blocked, never To do, so the table and the tab chip agree.
- **A Blocked or To do row leads with the move.** Its title names what failed and what it holds: `Refresh v2.2.1 failed and holds the environment in maintenance`. Its next line is the step, naming the failed job: `Fix the cause in Refresh fork-sourced canonicals, then re-dispatch Refresh.` Then the failed run's pill and Ask about this. It does not restate the state or its length; the chip has them. Opened, it shows the first and last attempts and the declared and running versions.
- **No repository column, tags or self-link.** Every row is osdu-spi-stack's, so the repository column goes, as do the priority and scope tags and the Open link that leads to Stack itself.
- **A single pull request shows its number,** `#538`, as a pill that opens it on GitHub, in place of `1 open`.
- **One version, release to running.** The release PR's row adds `Upgrade to v2.6.0 waits on it`. The version bump PR (head `env-bump/…`, `bump shared stackVersion to v2.6.0`) is a To do row titled `Upgrade to v2.6.0` that adds `merge to start Upgrade`. The Upgrade lane pairs with whichever is open, the bump first (see Stack lanes).
- **No thread list.** Stack threads nest under Today in the sidebar, and a request one opened shows on its row, dashed while pending.

## Timeline

Heading `Last 24 hours` or `Last 7 days`, with a `24 h | 7 days` switch. The range is 24 h each time the place opens. Seven days starts at local midnight six days back, so there is no part-day column on the left. There is no summary line of totals under the heading: the chart shows how busy the range was, and the Activity row labels the maintenance bands and the idle gaps with their lengths.

### Activity row

- Maintenance is a grey hatched band, with its full length printed on or beside it (`‹ 2 d 13 h` when it began before the range). The band and its label open a popover: span, and `Likely set by <run>. Likely cleared by <run>.`
- Borrows are blue bars over it, all the same height; touching borrows merge into one bar, whose popover names the forks it held. Fork overlap is not drawn; a borrow's popover still names what it overlapped.
- An idle gap longer than about an eighth of the range is labelled `idle 9 h 35 min`, on a backing so grid lines do not cross the text.

### Stack lanes

Refresh, Reset, Upgrade and Smoke. A scheduled lane has its cadence under its name, taken from the workflow's cron in the user's time zone (`Sun–Thu 22:00`, `nightly 02:15`); Reset and Upgrade have none.

- One bar per run, coloured by result: green, failed, running, cancelled. A popover gives the run's span, length, trigger and its link. A finished Smoke run's label is how long it took (`✓ 1 h 4 min`).
- A run started by hand on Refresh or Smoke carries a small ◆, `manual` in the key and in its popover's trigger. Reset is always started by hand and is not marked.
- A label drawn before its bar never runs past the range's left edge.
- A lane shows only its range. An empty lane draws nothing; the reset's age is on the first line.
- Upgrade's right edge says what the next version waits on, at now: `v2.6.0 waits on PR #554` while a release PR is open, `v2.6.0 waits on PR #555` while the version bump PR is open, each a pill that opens the PR. With no PR paired and a released version above the one declared, it says `v2.6.0 not adopted` in muted ink. An opened past day shows none of these.
- Smoke draws a dashed slot only for a nightly that did not run.
- The Reset lane is absent until core reads `env-reset.yml`.

### Forks

- 24 h: one row per fork that borrowed in the range, newest first. One bar per borrow, coloured by result. Overlapping borrows of one fork stack in tiers.
- 7 days: one **Borrows** row, directly under Activity: for each day with borrows, a pill with the count and, when any failed, the failed count in red with ✕ (`39 5✕`). Its tooltip names the forks and the failed ones (`16 forks · failed: partition, indexer ×2, indexer-queue ×2`). A pill or a day heading opens that day, whose 24 h view has every fork's row.
- Day headings carry the date only. Day headings and the last day's pills stay inside the now line.
- An opened day is the 24 h view of that day with `‹ 7 days` before its heading, which returns to 7 days and puts focus on that day's heading.
- No row for idle forks.

### Popovers

A borrow's popover: fork, branch, result, span and length, and, when other forks overlapped it, `Overlapped storage, legal for 16 min` (each fork once; above three, `Overlapped 5 forks for 16 min`). A borrow whose end GitHub never recorded says `end not recorded` in place of its end and length. Links: run, deployment, the fork's home. Popovers stay inside the pane, opening above their anchor when there is no room below. Close and Escape return focus to the anchor.

### Legend

One line under the timeline listing only the marks in the current range: green, failed, running, cancelled, borrowed, maintenance, missed nightly, ◆ manual.

## Data and its limits

- A borrow is a fork's deployment to the lane environment (`Azure/osdu-spi-*` deployments). In progress is running; success and failure end at their status time.
- GitHub marks a deployment INACTIVE when a newer one replaces it. Its end is the success or failure status before that, read from its statuses. Only a deployment with no such status has its end estimated: its start plus the median measured borrow, but no later than the same fork's next deployment. It is drawn as any other bar, its popover says `end not recorded`, and it is left out of fork overlap.
- Fork overlap counts only measured borrows of different forks, so it is a lower bound.
- Hold set and clear are matched to runs by time.
- The Upgrade lane pairs a version with a PR only on a whole read of osdu-spi-stack's pull requests: exactly one version bump PR naming a version above the one declared, else exactly one release PR naming a version above the latest release.

## Words

Every word on the place comes from core, as PS-09 requires; the window rewrites none. The window positions bars, counts a day's borrows for the Borrows row, and formats a length or a time with the helpers it already has. A run started by hand is `manual`, never `by hand`.
