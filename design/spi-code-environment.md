# Stack: who has the environment, and for how long

The Stack tab answers whether the shared environment is in use, idle or in maintenance and for how long, which forks borrowed it and how that went, when Refresh, Reset, Upgrade and Smoke ran, and how long each maintenance hold lasted. Stack is a tab of [Today](spi-code-today.md). Every word comes from core; the window positions bars, counts a day's borrows and formats lengths and times.

## First line

The stack repository's name (`osdu-spi-stack`) opens the repository menu, with a dot in its tone only when it is not fine, then the running version once core reads it. At the line's end sit the state chip, `Up 98%` and `Last reset 4 d`.

The state chip holds the state and its length, and after a dot only what the timeline cannot show. The first state that applies wins:

| State | When | Chip |
|---|---|---|
| In maintenance | A hold is open | `In maintenance 2 min · Upgrade v2.6.0 at provision` while a run is in flight (`queued` or `waiting` before it starts); the length alone otherwise |
| In use | A fork deployment to the lane is in progress | `In use 1 h 21 min · legal, search`; each name opens its live borrow |
| Usage unknown | No borrow in progress and fork deployments were not read whole | `Usage unknown · legal, file not read`, `5 forks not read` above three, `legal history incomplete` for a cut history, `Fork deployments not read` when none were; never "n of m" |
| Idle | Otherwise | `Idle 3 h 12 min`; `Idle` with no length when the last borrow's end is not known |

In use is the contiguous in-use stretch ending now, across forks; idle is the time since the last borrow ended. A length is rounded to whole minutes before it is split, so it never reads `60 min`.

Idle means no fork is deploying. A deployment ending is not the fork's Restore step, so a fork can still be proving while the tab says Idle. The sidebar never says in use.

`Up 98%` is the share of the last 21 days out of maintenance; its tooltip gives the holds over an hour and their total. When a day of holds was not read it reads `Up` with the not-read triangle and no figure.

`Last reset 4 d` is the newest finished reset's age, `today` within a day. It turns amber past 7 days, since the reset is weekly, and a failed reset reads `Last reset failed 4 d` in red. It is absent until core reads `env-reset.yml`.

## The table

Under the first line, one table in Overview's form holds the environment's own items and osdu-spi-stack's pull requests and issues, each once, in the section core gives it, so the table and the tab chip agree. It has no repository column, tags or link back to Stack.

- A Blocked or To do row names what failed and what it holds, then the step naming the failed job, the run's pill and Ask about this ([threads](spi-code-threads.md)). It does not restate the state or its length.
- A release PR's row adds `Upgrade to v2.6.0 waits on it`. The version bump PR (head `env-bump/…`) is `Upgrade to v2.6.0` and adds `merge to start Upgrade`.
- Every open osdu-spi-stack issue without a row above is in Backlog, whether or not a pull request is open, and is in no count on the tab chip. One issue's row is its title, without the `[feat]` its template puts first, then `Open` and its pill. Two or more share a row whose Open is an `n issues` pill with a card listing each.
- osdu-spi-stack asks for no review, so GitHub gives its pull requests no review decision. With the checks and the merge state read, such a pull request says `Open`, and `GitHub blocks the merge` beneath when it does. `Gate not read` is only for checks or a merge state that were not read.
- With nothing open it says `Nothing open: no pull requests or issues.`
- A pull request or issue list that was not read says so in the table.

## Timeline

`Last 24 hours` or `Last 7 days`, switched by `24 h | 7 days`; it opens on 24 h. Seven days starts at local midnight six days back.

- **Activity**: maintenance is a hatched band with its full length, whose popover says `Likely set by <run>. Likely cleared by <run>.` Borrows are bars over it; touching borrows merge. An idle gap longer than about an eighth of the range is labelled with its length. A hold too narrow for its length says it beside the band, unless that would cover another label; its popover always says it.
- **Stack lanes**: Refresh, Reset, Upgrade and Smoke, one bar per run coloured by result. A scheduled lane shows its cron cadence in the user's time zone. A run started by hand on Refresh or Smoke is marked ◆ `manual`, never "by hand"; Reset is always by hand and unmarked. Smoke draws a dashed slot for a nightly that did not start within three hours of its time. The Reset lane is absent until core reads `env-reset.yml`.
- **Upgrade's next version** sits under the lane's name, where the others show their cadence: `v2.6.0 next` while a release or version bump PR is paired, else `v2.6.0 not adopted` when a released version is above the one declared. It has no link, since the table's row holds the pull request. An opened past day shows neither.
- **Forks**: in 24 h, one row per fork that borrowed, newest first. In 7 days, one Borrows row with a pill per day, its count and the failed count (`39 5✕`). A pill or day heading opens that day's 24 h view, with `‹ 7 days` to return.
- The legend lists only the marks in the current range.

A borrow's popover gives fork, branch, result, span and length, and `Overlapped storage, legal for 16 min` when other forks overlapped it.

## Data and its limits

- A borrow is a fork's deployment to the lane environment. In progress is running; success and failure end at their status time.
- GitHub marks a replaced deployment INACTIVE; its end is the success or failure status before that. Only a deployment with no such status has its end estimated, as its start plus the median measured borrow and no later than the fork's next deployment. Its popover says `end not recorded`, and it is left out of overlap.
- Fork overlap counts only measured borrows of different forks, so it is a lower bound.
- Hold set and clear are matched to runs by time.
- Upgrade pairs a version with a PR only on a whole read of osdu-spi-stack's pull requests: exactly one version bump PR above the declared version, else exactly one release PR above the latest release.
