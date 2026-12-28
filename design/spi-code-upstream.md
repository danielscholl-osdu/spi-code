# Upstream

Upstream follows a change from GitLab to the forks: what is open upstream and close to merging, what the next sync brings and what it needs, what the last syncs brought, and which changes several forks share. Core computes every number and word; the window prints them.

## The place

- Upstream is a fixed sidebar row under Today, never a pin. Its mark is Queued's red chip, else its amber one, else the next-sync clock, else nothing, and its hover says what it counts: "3 to do on Upstream: schema, search, legal." Threads started on Upstream nest under that row.
- The title row is "Upstream" and the date, then "3 not read" when sources were not read, which opens Evidence. The tab row ends in New thread on Upstream, a Program thread whose back link returns here.
- Rows, Status pairs, deadline chips, relative When, the not-read triangle, "?" and "12+" read as on [Today](spi-code-today.md). Upstream has no legend, no ⌀, no ≥ and no banner.
- Rows open in place. The only popovers are the cards of Queued's pills.
- Nothing in the place counts or lists ports. A path the fork owns counts as dropped.
- Before the first sweep the place says "Reading the fleet." and draws no flow.

## Stages and tabs

Three cells in the order a change travels: Open upstream, Queued, Synced. Choosing a cell chooses its stage; arrows are never links. Each stage has two tabs, By fork and By change, and By fork opens first. By fork's chips, "3 blocked" and "5 to do", sum Status over Blocked and To do in the chosen stage; By change has no chips.

The place opens on Queued when its cell is red or amber, else on Synced when that is, else on Open upstream. The window reads that opening stage once when the place opens, so a sweep never moves the reader off a stage. A stage chosen in the session wins, and Today's Upstream cell always opens Queued.

## Rows by fork

- In Queued and Synced, By fork has one row per fork. A Today row that groups forks is split into its members, and the section's sum does not change. A row for a Today member keeps Today's id, and outside Queued its Status.
- What is the commit count with the cause in grey beneath: "13 commits" over "no filter rule for schemathesis-tests". It never prints Today's What.
- A fork in two sections is one row in the more urgent one. In Synced its second Status pair counts in its own section. In Queued the grey line names the second move and only the first counts.

## Open upstream

Sections Near merge, In review and Backlog, all grey: nothing here can be acted on until it merges. Readiness is GitLab's own merge status, the first that applies:

| Readiness | When |
|---|---|
| Draft | Marked draft upstream |
| Quiet | No update in 30 days |
| Not read | GitLab has not computed the status, or it is absent |
| In conflict | GitLab reports a conflict or a needed rebase |
| Near merge | GitLab reports `mergeable` |
| In review | Every other status, an unknown one included |

A fork's row names its readiest merge request, newest first, with readiness as its first pair. The second pair is what an open change would do (to rule, to upgrade, to adapt), else the next readiness. Drafts share one Backlog row and quiet merge requests another. No merge date is predicted, and no approval is claimed that was not read.

## Queued

Core gives every fork one leading state, the first that applies. The rows, the cell, the chips and the sidebar mark all count forks by it. A state that was proved is kept, with its triangle, when another source was not read.

| State | Section | Status |
|---|---|---|
| Sync halted | Blocked | Halted |
| The sync itself failed | Blocked | Failed |
| A queued commit has no filter rule | To do | Rule |
| A version bump that is not part of a sync PR's move | To do | Upgrade |
| A sync PR Today has a move for | Today's section | Review, Waiting or Failing |
| Any other open sync PR | In progress | Checking while its checks run, else Open |
| The sync is running | In progress | Running |
| Commits proved to arrive at the next sync | Next sync | Arriving |
| Any other commits | Next sync | Queued, with why |
| No commits, every source read | Next sync | Up to date |
| Anything else | Next sync | Not read |

Rule is core's halt prediction, so it agrees with Today. Which version bumps are part of a sync PR's move is on [Today](spi-code-today.md).

Arriving is a promise. It needs the fork's queue, PRs, issues, runs, filter and diffs read whole, no cascade active on the fork, and at least one commit known not to be a merge that passes the filter. Anything short of that reads Queued with the first reason that applies: the cascade, "all dropped by the filter", or the newest title.

A fork with two moves shows the leading one and its detail names the other, "PR #123 to review". Commits upstream past those the PR holds add "3 more queued", with no date. Hovering the commit count gives the split; merge commits are counted apart.

The next sync's time is said once, at Next sync's heading. A scheduled run starts late, so for 90 minutes past its time, while a fork reads Arriving and has had no sync run since, the heading reads "due 18:00".

Two or more forks that are up to date, not read or running share one pill row ("14 forks") whose card names each fork. Up to date is said only when a complete compare, or a fresh head that matches the synced or evaluated commit, proves zero commits. It says nothing about main.

The cell's value is the first count that is not zero, in this order, and the sub line is the rest; together they add up to the fleet: stopped (red), to do as its most urgent word (amber: to rule, to upgrade, failing, to review, waiting), in progress (blue), arriving, queued, not read, then up to date, green only when it is every fork. Stopped, to do and arriving take "+" when something unread could raise them; the others count what was proved.

Today counts operations and Queued counts forks: a fork that is halted and has a PR to review is two on Today and one here.

## Synced

Sections Blocked, To do and Activity. Blocked and To do are Today's Integration and cascade members with Today's Status. Such a row names a commit count only when core ties its PR to the fork's latest sync. A cascade that only waits is a note above the sections, never a row.

An Activity row is a fork's latest sync PR merged in the last 14 days. The place says synced, never "on main", because core cannot prove main for one sync. A sync's commits are the GitLab compare between the upstream commit its title names and the one the sync before it names, "Commits between sync targets"; they have titles and parents only, so no effect. Without that compare the row reads "range not read" and still counts.

The cell reads stopped, else failing, else to approve, else synced over "last 14d". It is red only for a stopped integration and green only on a complete read with no member Blocked or To do.

## By change

A row groups look-alikes in two or more forks and names the forks beneath; it does not claim they are one change. Each change has one key, the first that applies: the halt entry, the Java version, the os-core-common version, the enforcer rule, then the normalised title. Two keys never join through a third. Several values of one library take the highest release, and a SNAPSHOT counts only when alone.

A group never crosses stages. In Open upstream groups sit in their readiest member's section, every open merge request is in exactly one row, and the members sum to the cell. In Queued and Synced, changes in one fork share a "Single changes" row and the rows need not sum; By fork is the complete list. With no change to show, By change draws By fork's rows that need nothing.

## Ask about this

Ask about this ends a fork's row and the row of one merge request. A row on several forks has none. What Copilot is told is in [threads](spi-code-threads.md).

## Not read

A count an unread source could raise reads "12+"; nothing found with something unread reads "?". A row is marked only when its own source was not read. One forge failing does not blank the other.

| Not read | The place |
|---|---|
| A fork's merge request list | Its row reads "? open"; Open upstream's counts carry "+" |
| A merge request's status | It reads "merge status not read"; the near merge count carries "+" |
| A diff, a cut diff, or the fork's filter | Its effect is not read, and never arrives or dropped |
| A fork's queue | It is Not read unless another source proved its state |
| A fork's PRs, issues or runs | It never reads Arriving or Up to date |
| A fork's sync history, or one short of 14 days | The synced count carries "+" |
| A sync's range | "range not read"; the synced count stays exact |

A row kept from an earlier sweep is outside every count. A fork's fresh queue stands when only its merge request list failed. A cell is green only on a complete read.
