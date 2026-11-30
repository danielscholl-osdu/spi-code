# Upstream

The mock is [spi-code-upstream.html](spi-code-upstream.html). Open it directly from the file; its controls switch state, palette, theme and width, and a hash such as `#busy-queued-change-dark-520-r0` selects a state, stage, tab, opened row, theme and width. Sample data is illustrative.

This page owns the Upstream place: its header, its three stages, its two tabs, its rows, what opens under them and what it says when something was not read. Where the mock and this page differ, this page wins. What it does not restate about the parts it takes from Today is in [Today](spi-code-today.md).

## What Upstream answers

What is open upstream and close to merging, what the next sync brings and what it needs, what the last syncs brought, and which changes several forks share.

Core computes every number and word. The window prints them.

## Taken from Today

Colour meanings, icon tiles, sentence case, the column grid, section names and dots, Status as `<number> <word>` with an optional second pair, relative When with the exact time on hover, deadline chips, the new dot, the not-read triangle, “?” and “12+”, the header pill, the calm lines and the 840 and 520 px layouts are Today's.

The place has no magenta, legend, ⌀, ≥, banner or status line, and no popovers. Rows open in place.

Nothing in the place counts or lists ports. A path the fork owns counts as dropped.

## Header

“Upstream” and the date, then “⚠ 3 not read” when the read is partial, “Read 14:11 · 13 forks”, Read again and the pin. The pill opens Evidence on all gaps. There is no link to Forks.

## Flow

Three cells, always boxed and always the same shape, in the order a change travels: Open upstream, Queued, Synced. Each is a value over a sub line. Choosing a cell chooses its stage; the chosen cell has a pressed outline. Arrows are never links.

| Cell | Value | Sub line | Tone |
|---|---|---|---|
| Open upstream | “90 · 4 near merge” | “12 forks” | Always grey |
| Queued | “3 stopped”, else “1 to rule”, “1 to upgrade” or “1 to review”, else “1 running”, else “13 behind”, else “0 behind” | Commits and forks, or “sync in 4h” | Red, amber, blue, grey, green, in that order |
| Synced | “2 stopped”, else “6 failing”, else “2 to approve”, else “13 synced” | The rest, or “last 14d” | Red only for a stopped integration, amber for failing or to approve, else green |

Synced's stopped, failing and to approve counts are Today's Integration members. Failing is amber, as on Today's Integration cell. Synced is green only when GitHub was fully read and no integration member is Blocked or To do. A cascade that only waits is a figure, never a row.

The opening stage is Queued when it is red or amber, else Synced when it is red or amber, else Open upstream. The pinned row opens the stage last chosen this session, else the opening stage. Today's Upstream cell always opens Queued. The chosen stage and tab last for the session, and a selection survives a sweep.

## Tabs

By fork, then By change. By fork opens first. Its chips, “3 blocked” and “5 to do”, are the sum of Status over Blocked and To do in the chosen stage. By change has no chips.

## Rows

- In Queued and Synced, By fork has one row per fork. A Today row that groups forks is split into its members, each with its own Status, and the section's sum does not change. Forks that share one passive state, such as “0 behind” or “0 synced”, share a row.
- A row for a Today member keeps Today's id and Status.
- What prints the commits, with the cause in grey beneath: “13 commits” over “no filter rule for schemathesis-tests”. It never prints Today's What. Synced's Blocked and To do rows name commits only as Synced says.
- A fork in two sections is one row in the more urgent one. Its second Status pair counts in that pair's own section: “1 halted” over “1 to review” is one blocked and one to do.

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

The sections are Blocked, To do, Automation and Activity. An empty section is not drawn. Queued draws no Backlog until a source names what it holds.

| Section | Holds |
|---|---|
| Blocked | Halted and failed syncs |
| To do | To upgrade, to review, to rule |
| Automation | A fork whose queue only waits for the run, “1 waiting”; a running sync; the nightly run, “13 forks · Upstream sync · 0 behind · in 4h” |
| Activity | The nightly run's results, “3 failed” over “10 unchanged” |

A sync PR whose checks fail for another cause reads “failing”, in the section Today gives it. To rule is core's halt prediction, so it agrees with Today.

Hovering the commits gives the split: “3 need action · 4 arrive · 6 merges · oldest 60d”. A commit's effect is its own, and merge commits are counted apart.

“0 behind” is said only when a complete compare, or a fresh head that matches the synced or evaluated commit, proves zero.

## Synced

The sections are Blocked, To do and Activity.

Blocked and To do are Today's Integration and cascade members, with Today's Status. They are how the place shows what is stuck before main. Such a row names a commit count only when core ties its PR to the fork's latest sync. Otherwise What is the cause when there is one. With no cause, use “Integration PR” for a To do row whose link is a PR, and Today’s What for other members such as deployments and cascades. A fork with a Blocked or To do row has no Activity row.

An Activity row is a fork's latest sync PR merged in the last 14 days: “14 commits”, “1 synced”, “4d ago”. The place says synced and never “on main”, because core cannot prove main for one sync. The fork's page and Today's Main cell show main.

A sync's commits are the GitLab compare between the upstream commit its title names and the one the sync before it names, labelled “Commits between sync targets”. They have titles and parents only, so a synced commit has no effect word. Without that compare the row reads “range not read” and still counts as a sync.

## By change

A row is a group of look-alikes in two or more forks, with the forks named in grey beneath it. It does not claim they are one change.

Every change has one key, the first that applies: the halt entry, the Java version, the os-core-common version, the enforcer rule, then the normalised title. Two keys never join through a third change. Several values of one library take the highest release, and a SNAPSHOT counts only when alone. Synced commits group by title, with merge commits outside.

A halt or toolchain group is named by its entry or value: “renovate.json”, “os-core-common 10.0.0”. A title group takes its newest title. So “os-core-common 10.0.0” is one row on the five forks whose queues carry it, and “os-core-common 10.0.1” joins the open changes of file, storage and indexer, though their titles differ.

A group never crosses stages. In Open upstream it sits in the section of its readiest member. Its first pair is that readiness and how many members have it, and its second the effect or nothing. Opened, each member says its own.

In Open upstream each listed change in one fork has its own row, every open merge request is in exactly one row, and the members sum to the cell. In Queued and Synced, changes in one fork share one “Single changes” row, and the rows need not sum: a fork whose sync failed may have no row here. By fork is the complete list.

## Opened rows

- **Open upstream** lists the fork's merge requests with readiness and effect, then its drafts and quiet ones as counts. A single merge request does not repeat its title.
- **Queued** has, in order: forks missing the same rule, Needs action with an amber dot, Arrives, Dropped, Merge commits, then the action and pills.
- **Synced** has the commits between sync targets, then Merge commits. A row whose PR core does not tie to that sync has neither.
- **By change** lists each member with its fork and its link, and in Open upstream its own readiness and effect.

Ask about this ends a fork's row and the row of one merge request or a one-fork group. A group on several forks has none. What Copilot is told is in [threads](spi-code-threads.md).

## Not read

A count an unread source could raise reads “12+”. Nothing found with something unread reads “?”. A row is marked only when its own source was not read, with the triangle after its first Status pair. One forge failing does not blank the other.

| Not read | The place |
|---|---|
| A fork's merge request list | The fork's row reads “? open”; Open upstream's counts, Backlog and the fork count of a group carry “+” |
| A merge request's status | A row whose statuses are all unread reads “3 open” with the triangle, in In review. With some read, the read status carries “+” and the triangle and the second pair is the effect or nothing. The near merge count carries “+” or reads “?” |
| A merge request's or commit's diff, or a cut one, or the fork's filter | Its effect is not read, and never arrives or dropped |
| A fork's queue | “? behind”; Queued reads “?” when nothing else was found |
| A fork's PRs, issues or runs | Its queue never reads waiting or current |
| A fork's sync history, or one that does not reach back 14 days | The synced count carries “+” |
| A sync's range | “range not read” on its row; the synced count stays exact |

A row kept from an earlier sweep is outside every count. A fork's fresh queue stands when only its merge request list failed. A cell is green only on a complete read.

On a first read the place says “Reading the fleet.” and draws no flow.

## Sidebar

The pinned row's mark is Today's, and where it lands is under Flow.

## Narrowest centre

At 520 px each cell puts its icon beside its label, over the value and sub line. Every arrowhead keeps Today's gap before the next cell's border.

## Left for later

- Sync now, on an opened fork in Queued, arrives with M4. It shows only when core hands over a typed, eligible one-fork Prepare, and it raises an approval card.
