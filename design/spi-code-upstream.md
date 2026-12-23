# Upstream

The mock is [spi-code-upstream.html](spi-code-upstream.html). Open it directly from the file; its controls switch state, palette, theme and width, and a hash such as `#busy-queued-change-dark-520-r0` selects a state, stage, tab, opened row, theme and width. Sample data is illustrative.

Queued's By fork tab has its own mock, [spi-code-upstream-queued.html](spi-code-upstream-queued.html), whose hash picks a state: `#now`, `#tonight`, `#early`, `#busy`, `#nightly`, `#clear`, `#partial`. The first mock still draws the earlier Queued.

This page owns the Upstream place: its header, its three stages, its two tabs, its rows, what opens under them and what it says when something was not read. Where the mock and this page differ, this page wins. What it does not restate about the parts it takes from Today is in [Today](spi-code-today.md).

## What Upstream answers

What is open upstream and close to merging, what the next sync brings and what it needs, what the last syncs brought, and which changes several forks share.

Core computes every number and word. The window prints them.

## Taken from Today

Colour meanings, icon tiles, sentence case, the column grid, section names and dots, Status as `<number> <word>` with an optional second pair, or in Queued as the Forks tab's one weighted word, relative When with the exact time on hover, deadline chips, the new dot, the not-read triangle, “?” and “12+”, the header pill, the calm lines and the 840 and 520 px layouts are Today's.

The place has no magenta, legend, ⌀, ≥, banner or status line. Rows open in place, and the only popovers are the cards of Queued's pills.

Nothing in the place counts or lists ports. A path the fork owns counts as dropped.

## Header

“Upstream” and the date, then “⚠ 3 not read” when the read is partial, and the pin. The pill opens Evidence on all gaps. There is no link to Forks.

## Flow

Three cells, always boxed and always the same shape, in the order a change travels: Open upstream, Queued, Synced. Each is a value over a sub line. Choosing a cell chooses its stage; the chosen cell has a pressed outline. Arrows are never links.

| Cell | Value | Sub line | Tone |
|---|---|---|---|
| Open upstream | “90 · 4 near merge” | “12 forks” | Always grey |
| Queued | The first count that is not zero, as [Queued](#queued) says | The other counts | Red, amber, blue, grey, green, in that order |
| Synced | “2 stopped”, else “6 failing”, else “2 to approve”, else “13 synced” | The rest, or “last 14d” | Red only for a stopped integration, amber for failing or to approve, else green |

Synced's stopped, failing and to approve counts are Today's Integration members. Failing is amber, as on Today's Integration cell. Synced is green only when GitHub was fully read and no integration member is Blocked or To do. A cascade that only waits is a figure, never a row.

The opening stage is Queued when it is red or amber, else Synced when it is red or amber, else Open upstream. The pinned row opens the stage last chosen this session, else the opening stage. Today's Upstream cell always opens Queued. The chosen stage and tab last for the session, and a selection survives a sweep.

## Tabs

By fork, then By change. By fork opens first. Its chips, “3 blocked” and “5 to do”, are the sum of Status over Blocked and To do in the chosen stage. In Queued they count forks, which are its rows. By change has no chips.

## Rows

- In Queued and Synced, By fork has one row per fork. A Today row that groups forks is split into its members, each with its own Status, and the section's sum does not change. Forks that share one passive state, such as “0 synced”, share a row.
- A row for a Today member keeps Today's id and, outside Queued, Today's Status.
- What prints the commits, with the cause in grey beneath: “13 commits” over “no filter rule for schemathesis-tests”. It never prints Today's What. Synced's Blocked and To do rows name commits only as Synced says.
- A fork in two sections is one row in the more urgent one. In Synced its second Status pair counts in that pair's own section: “1 stopped” over “1 to approve” is one blocked and one to do. In Queued the grey line names the second move and only the first counts.

## Open upstream

The sections are Near merge, In review and Backlog. All are grey: nothing here can be acted on until it merges.

Readiness is GitLab's own merge status. The first that applies wins:

| Readiness | When |
|---|---|
| Draft | Marked draft upstream |
| Quiet | No update in 30 days |
| Not read | GitLab has not computed the status, or the status is absent |
| In conflict | GitLab reports a conflict or a needed rebase |
| Near merge | GitLab reports `mergeable` |
| In review | Every other status, an unknown one included |

A fork's row names its readiest merge request, newest first, with readiness as its first pair. What an open change would do is the second pair, in Today's words: to upgrade, to rule, to adapt. With no such change the second pair is the next readiness. Drafts and quiet merge requests are one row each in Backlog, whose When is the row's oldest age.

No merge date is predicted, and no approval is claimed that was not read.

## Queued

Core gives every fork one leading state, the first in this table that applies. The rows, the cell, the chips and the sidebar's mark all count forks by it. A state that was proved is kept, with its triangle, when another source was not read.

| State | Section | Status | Detail | Open |
|---|---|---|---|---|
| Sync halted | Blocked | Halted, solid red | “no filter rule for `x`” | Issue |
| The sync itself failed | Blocked | Failed, solid red | The cause, when proved | Run |
| A queued commit has no filter rule | To do | Rule, amber outline | “no filter rule for `x`” | Commit |
| A version bump that is not part of a sync PR's move | To do | Upgrade, amber outline | The library and version | Commit |
| A sync PR Today has a move for | The one Today gives it | Today's word: Review or Waiting, amber outline; Failing, filled amber | The cause, and the version it brings | PR |
| Any other open sync PR | In progress | Checking, blue, while its checks run; else Open, grey | The version it brings | PR |
| The sync is running | In progress | Running, blue | None | Run |
| Commits proved to arrive at the next sync | Next sync | Arriving, grey | The newest title that arrives | None |
| Any other commits | Next sync | Queued, grey | Why | None |
| No commits, with every source read | Next sync | The green pill | | |
| Anything else | Next sync | The Not read pill | | |

To rule is core's halt prediction, so it agrees with Today. Which version bumps are part of a sync PR's move is in [Today](spi-code-today.md).

**Arriving** is a promise, so it needs all of: the fork's queue, PRs, issues, runs, filter and diffs read whole; no cascade active on the fork, since the sync stops on one; and at least one commit that is known not to be a merge and passes the filter. It says the next sync takes the commits up. When they leave the tree unchanged, that run marks them read and the fork turns up to date. A queue that misses any of these reads **Queued**, with the first reason that applies: “a cascade is active on the fork”, “all dropped by the filter”, or the newest title with the not-read triangle.

A fork with two moves shows the leading one, and its detail names the other, “PR #123 to review”. When upstream has commits past the ones the PR holds, the detail ends “3 more queued”, with no date.

What is the commit count, which opens the row. Hovering it gives the split: “3 need action · 4 arrive · 6 merges · oldest 60d”, with “1 to check in review” for a version bump that is part of the PR's move. A commit's effect is its own, and merge commits are counted apart. When is Today's: its deadline chip, else the age. A row in Next sync has none.

### Sections

Blocked (red), To do (amber), In progress (blue) and Next sync (grey). An empty section is not drawn. Queued draws no Backlog until a source names what it holds.

The next sync's time is said once, at the right of Next sync's heading: “in 24h”. A scheduled run starts late, so for 90 minutes from its time, while a fork reads Arriving and has had no sync run since that time, the heading reads “due 18:00”. Deadline chips use the same time.

Next sync's rows go Arriving, Queued, the Not read pill, then the green pill. Blocked and To do go by deadline, then oldest first.

### Pills

A pill stands for two or more forks in one state with nothing more to say about each. One fork is named, and its Open cell has the link its card line would have.

| Pill | Beside it | Its card, one line a fork by name |
|---|---|---|
| Green, “14 forks”, with a tick | Up to date | The day its last sync PR merged and its last completed run |
| Amber, “3 forks”, with the triangle | Not read | What was not read, and its last completed run when that was read |
| Blue, “15 forks” | Running | Its run |

A card opens on hover, on focus or on a click, as Today's do. It opens toward the side with more room and scrolls when its lines do not fit. A date the sweep does not hold is left blank. The triangle opens Evidence.

Up to date says nothing about main: a fork in the green pill can have a failing integration PR, which is Synced's to show. It is said only when a complete compare, or a fresh head that matches the synced or evaluated commit, proves zero commits.

A failed sync is a Blocked row and a new sync PR a To do row, so Queued has no Activity. What each run did is on the fork's page.

### The cell

The value is the first of these that is not zero and the sub line is the rest, in this order. Together they add up to the fleet.

| Count | As the value |
|---|---|
| Blocked forks | “2 stopped”, red |
| To do forks | The most urgent word and how many have it, amber: “1 to rule”, “1 to upgrade”, “1 failing”, “2 to review”, “1 waiting”, in this order |
| In progress forks | “2 in progress”, blue |
| Arriving forks | “3 arriving”, grey |
| Queued forks | “2 queued”, grey |
| Forks not read | “3 not read”, grey |
| Up to date forks | “17 up to date”, green, only when it is every fork |

In the sub line to do reads “3 to do”, or “1 more to do” when the value names some of them. When every fork is up to date the sub line reads “no commits waiting”. Hovering the cell gives the commit total. Stopped, to do and arriving take “+” when something unread could raise them. The others count what was proved and take none.

Today counts operations and Queued counts forks: a fork that is halted and has a PR to review is two on Today and one here.

## Synced

The sections are Blocked, To do and Activity.

Blocked and To do are Today's Integration and cascade members, with Today's Status. They are how the place shows what is stuck before main. Such a row names a commit count only when core ties its PR to the fork's latest sync. Otherwise What is the cause when there is one. With no cause, use “Integration PR” for a To do row whose link is a PR, and Today's What for other members such as deployments and cascades. A fork with a Blocked or To do row has no Activity row.

An Activity row is a fork's latest sync PR merged in the last 14 days: “14 commits”, “1 synced”, “4d ago”. The place says synced and never “on main”, because core cannot prove main for one sync. The fork's page and Today's Main cell show main.

A sync's commits are the GitLab compare between the upstream commit its title names and the one the sync before it names, labelled “Commits between sync targets”. They have titles and parents only, so a synced commit has no effect word. Without that compare the row reads “range not read” and still counts as a sync.

## By change

A row is a group of look-alikes in two or more forks, with the forks named in grey beneath it. It does not claim they are one change.

Every change has one key, the first that applies: the halt entry, the Java version, the os-core-common version, the enforcer rule, then the normalised title. Two keys never join through a third change. Several values of one library take the highest release, and a SNAPSHOT counts only when alone. Synced commits group by title, with merge commits outside.

A halt or toolchain group is named by its entry or value: “renovate.json”, “os-core-common 10.0.0”. A title group takes its newest title. So “os-core-common 10.0.0” is one row on the five forks whose queues carry it, and “os-core-common 10.0.1” joins the open changes of file, storage and indexer, though their titles differ.

A group never crosses stages. In Open upstream it sits in the section of its readiest member. Its first pair is that readiness and how many members have it, and its second the effect or nothing. Opened, each member says its own.

In Open upstream each listed change in one fork has its own row, every open merge request is in exactly one row, and the members sum to the cell. In Queued and Synced, changes in one fork share one “Single changes” row, and the rows need not sum: a fork whose sync failed may have no row here. By fork is the complete list.

When a stage has no change to show, By change draws By fork's rows that need nothing, as By fork draws them.

## Opened rows

- **Open upstream** lists the fork's merge requests with readiness and effect, then its drafts and quiet ones as counts. A single merge request does not repeat its title.
- **Queued** has, in order: forks missing the same rule, Needs action with an amber dot, Check in review with an amber dot, Arrives, Dropped, Merge commits, then the action and pills. Check in review holds the version bump that is part of the sync PR's move.
- **Synced** has the commits between sync targets, then Merge commits. A row whose PR core does not tie to that sync has neither.
- **By change** lists each member with its fork and its link, and in Open upstream its own readiness and effect.

Ask about this ends a fork's row and the row of one merge request or a one-fork group. A group on several forks has none. What Copilot is told is in [threads](spi-code-threads.md).

## Not read

A count an unread source could raise reads “12+”. Nothing found with something unread reads “?”. A row is marked only when its own source was not read, with the triangle after its first Status pair, or in the icon's place on the Not read pill's row. One forge failing does not blank the other.

| Not read | The place |
|---|---|
| A fork's merge request list | The fork's row reads “? open”; Open upstream's counts, Backlog and the fork count of a group carry “+” |
| A merge request's status | A row whose statuses are all unread reads “3 open” with the triangle, in In review. With some read, the read status carries “+” and the triangle and the second pair is the effect or nothing. The near merge count carries “+” or reads “?” |
| A merge request's or commit's diff, or a cut one, or the fork's filter | Its effect is not read, and never arrives or dropped |
| A fork's queue | It is in the Not read pill unless another source proved its state |
| A fork's PRs, issues or runs | It never reads Arriving or Up to date |
| A fork's sync history, or one that does not reach back 14 days | The synced count carries “+” |
| A sync's range | “range not read” on its row; the synced count stays exact |

A row kept from an earlier sweep is outside every count. A fork's fresh queue stands when only its merge request list failed. A cell is green only on a complete read.

On a first read the place says “Reading the fleet.” and draws no flow.

## Sidebar

The row's mark is Queued's red chip, else its amber one, else the near-sync clock, else nothing. Its hover says what it counts: “3 to do on Upstream: schema, search, legal.” Where the row lands is under Flow.

## Narrowest centre

At 520 px each cell puts its icon beside its label, over the value and sub line. Every arrowhead keeps Today's gap before the next cell's border.

## Left for later

- Sync now, on an opened fork in Queued, arrives with M4. It shows only when core hands over a typed, eligible one-fork Prepare, and it raises an approval card.
