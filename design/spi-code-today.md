# Today

Today is the program's home. In a few seconds it answers: is anything broken, what is mine to do now, what is running or coming, and can I trust what I am reading. Every word on screen does work, and nothing explains the interface. The window's top row, panes, popovers and the Evidence page are in [the window](spi-code-window.md).

Four rules hold everywhere on Today:

- Core computes every number and word; the window prints them.
- A count is a number with an at-least flag, drawn as `12+`.
- Something not read says so. It is never 0; only a known empty read yields 0.
- Today shows what GitHub and GitLab read, whoever acted. It never assumes the app ran a flow.

## Tabs

Today's tabs are Overview, Forks, Template, Stack, Releases and Security. There is no Activity tab and no right-hand column.

- Overview and Forks are this page's.
- Template is the home of osdu-spi. What it shows is in [Template](spi-code-template.md).
- Stack is the home of osdu-spi-stack and the environment. What it shows is in [Environment](spi-code-environment.md). In the window the Environment scope is called Stack.
- Releases is in [Releases](spi-code-releases.md).
- Security is in [Security](spi-code-security.md).

Upstream is a place beside Today, not a tab: [Upstream](spi-code-upstream.md).

Each tab's chip:

- Overview carries the split as counts, "3 blocked" in red and "15 to do" in amber. A count of none is left out.
- Forks reads "n blocked" when any fork has a Blocked cell or a failing Main, and names those forks on hover. A failing sync or integration PR belongs to To do, so the chip leaves it out.
- Template, Stack and Security count the Blocked and To do members core homes on that tab, by the same rule as Overview. A line whose members live on several tabs gives no tab a number; it makes the count at least. A source not read, with no count, shows the amber not-read triangle in place of the count.
- Releases has no members of its own, so its chip is only the triangle when something was not read.

The tab row stays at the top of the pane while the tab scrolls under it. The sidebar's Today row and Find return to the tab and filter last shown this launch. ⌘L opens Forks.

## The title row

"Today" and the sweep's date, then an amber "⚠ n not read" button when the read is partial. It counts the tabs' unread sources too, names them on hover and opens Evidence for the whole sweep. The title row has no read time, fork count, progress or Read again: the sidebar's footer sweep says when the last read was and starts one.

When Blocked and To do are empty on a complete read, the first line is "No action needed" with a green tick. While a sweep runs it keeps that line with a muted "as of 15:21". A partial read says "No action found" with "partial read" and the amber triangle. Before the first sweep it says "Reading the fleet.", and each place tab shows its own waiting line. Maintenance alone is not an action.

## Colour

Red means blocked, failing or stopped. Amber means attention: to do, not read or maintenance. Blue means running now. Green appears only for a complete read that came back empty or good. Grey means nothing to act on now. Teal means a link, the selected tab or a new dot.

## The fleet flow

The flow shows how code reaches main across the forks, above every tab. Its shape never changes; only colour does. Upstream, Sync PR, Integration, Main and Environment are boxed; Template, Release, Dependabot and Other PRs are not. The doors' lane is labelled "Direct to main".

Every cell has an icon tile: the icon is the station, the tile carries the state. In a cell, red comes first, then the value, then running, then clear.

- Upstream reads "0 behind", "13 behind" or "3 stopped".
- Sync PR, Integration and the PR doors read bare open counts, "0" or "8 · 6 failing"; screen readers also hear "open". Integration can read "n waiting" for forks waiting for a cascade.
- Template reads "7 to dispatch" or "3 to review".
- Main reads "13 passing", or "2 failing" over "11 passing", or "12 passing" over "1 running". Main's words are passing and failing, never green and red.
- Environment shows the version alone when ready and idle, "Ready" over the version and busy lanes when lanes run, and "Maintenance" in amber over the version.
- A cell whose value would read 0 or ? but holds Today rows reads those rows instead, as "2 to do".
- A small teal dot on the Dependabot or Other PRs tile says a PR opened on a fork since the last look on an earlier day. The tile stays grey and the count bare; hover says "2 new since 11-27 17:40". No other cell has one.

### Where a cell leads

- Upstream always opens Upstream at Queued, Template always opens the Template tab, and Environment always opens Stack, whatever their colour.
- Every other red or amber cell filters Overview, from any tab, a failing Main included. Main is otherwise a readout, never a link.
- Sync PR and Integration with open PRs and no Today rows open Forks.
- Release, Dependabot and Other PRs filter Overview whenever they hold a PR, to one row per PR with its fork, what it is, its PR and its age.
- The pressed cell is outlined, and pressing it again shows all. The filter's scope, such as "Integration · 8 waiting", sits at the right of the tab row beside "Show all". Overview's chip keeps fleet totals while a filter is on.
- A station filter keeps only its members, one row each, and hides pending, Automation, Backlog and Activity. A door filter keeps only that door's Backlog rows.
- A clickable cell's title names where it leads. The flow has no chevrons.

## Not read

A small amber triangle beside a cell's label, a row's When or a Forks cell says what was not read. Hover or focus names it; a click opens Evidence for that one item. It is reachable by Tab, is its own link and never sits inside another.

A value reads `?` in amber when nothing was found but not all was read, and `12+` for at least twelve. Its tile is grey. At least applies everywhere the same count appears: the flow, tab chips, sidebar marks, rows and Forks. A row is marked only when its own source was not read.

## The count

Overview's chip, the sidebar's Today mark, the dock badge and the tray share one count: the sum of Status over Blocked and To do.

- A row that says "n forks" counts n.
- One operation across many forks counts 1 when its Status is one thing: one critical alert across 13 forks counts 1, and provider changes count 1, on Upstream.
- An object on two rows counts once, on the first.
- A rerun or check still in flight is not the operator's yet. It sits under Automation and is not counted.
- Pending requests are not members and are not counted.
- A red Main is one Blocked row, "2 forks · Main · 2 failing", and is counted.
- A teal new dot is not a count: it changes no figure, chip, mark or "No action needed".

## Overview

Overview covers the whole program. Its sections share one table, in this order: Blocked, To do, pending, Automation, Backlog, Activity. Blocked is what cannot move until you act; To do is everything else whose next move is yours.

The columns are an icon, Where (one fork or "n forks"), What (a noun, with grey detail beneath), Status (`<number> <word>`, with an optional second pair), Open (a PR pill) and When (relative time, the exact time on hover). Their headings sit on the first section's heading line.

osdu-spi's and osdu-spi-stack's own PRs in Blocked or To do show on Overview and on their own tab, and count once. Core classifies each by the gate it actually waits on, with no release-specific exception. An open osdu-spi or osdu-spi-stack release PR is a To do row.

### Rows

- No row opens in place, and there are no chevrons or folds. A group's Where is an "n forks" pill, amber in To do and red in Blocked. Hover, focus or a click shows its card: the next step, one line per fork with its PR and age, then Ask about this. A click pins the card; Escape or a click elsewhere puts it away. A rollout's card adds the forks with no open sync PR.
- A row of one fork shows its next step in a card on its What, with Ask about this. On a row of several forks Ask about this starts an All services thread; on a row of one fork, a thread in that fork. [Threads](spi-code-threads.md) says what the thread is told.
- An alert's card leads with its next step and ends with how many open vulnerabilities it holds.
- A link that names a row marks it: the row scrolls into view and is outlined until a click elsewhere.
- Deadlines come first in Blocked and To do, soonest first. Failing rows follow, then the rest, oldest first.
- A deadline is a clock chip in place of the age, "Tue 02:00", red in Blocked and amber in To do, with the reason on hover.
- A proved cause follows the headline in muted text. Core's codes and verbs never show.
- A teal dot marks a row that holds something new since the last look on an earlier day, so Friday night's work is still marked on Monday. With no earlier look there is no dot.
- A rollout row draws its bar across its forks, with the tally beneath.
- The next move on a failed run is in [the service page](spi-code-service-views.md).

### An open sync PR

A fork with an open upstream sync PR has one move, the PR's own: review it or fix it.

- An os-core-common bump the PR is proved to hold is part of that move. It raises no Upgrade row. The row says the version the PR's tree ends on, "brings os-core-common 10.1.0", from the upstream commit the PR syncs to and that commit's first parents. A version only a release branch names is not said, and nothing is said when a commit on that path was not read whole.
- A bump the PR is not proved to hold is its own Upgrade row, due at the next sync. A Java bump always keeps its Upgrade step, because the fork pins its own Java version.
- When the sync run opened or updated the PR and only its Sync Build failed, the PR is Failing with "fails Sync Build", and no Sync failed row is raised for that run. When the PR or the failed job was not read, the run's own row stays.
- A sync run that stopped at "Check for active cascades" raises no row, and while a cascade is active on a fork the next sync skips it.

### Pending, Automation, Backlog and Activity

pending holds requests a thread opened that no sweep row holds yet. Each is a dashed row naming its scope and opening its thread. Once a sweep row holds the request, that row carries the thread's marker instead. A request on osdu-spi or osdu-spi-stack also draws on its own tab.

Automation lists every job the flow shows as running, then scheduled work, in the flow's own words and by time. The scheduled Upstream sync row counts the forks the next run will try, leaving out a fork with an active cascade.

Backlog holds work a person can take later, on forks only; osdu-spi's and osdu-spi-stack's sit on their own tabs. It has at most Release PRs, Dependabot PRs, Other PRs, Issues, Critical alerts and High alerts. A row's Where is a grey "n forks" pill whose card lists what it holds: each fork's release PR; Dependabot PRs grouped by package and target version when the same bump is open on two or more forks, then the others; other PRs and issues grouped by title. A remainder counted above, such as "2 more in To do", sits at the card's foot. Backlog rows show their oldest age.

Critical alerts reads "15 open" and holds the criticals in the forks' shipped upstream code, above High alerts. A critical alert in SPI code is a To do row. High alerts reads "121 open", with no colour, and "24 SPI · 97 upstream" on hover, which counts what the row holds. An upstream package or rule with alerts of both severities is split between the two rows. One in SPI code stays whole in High alerts, its criticals in the SPI count. Each row's age is the oldest alert it counts, and it has none when one of them has no date.

A list this sweep did not read marks both rows, and High alerts reads "? open" when only Critical alerts has a row. A program repository's alerts count, in High alerts, only when no fork has any. Alerts kept from a list this sweep did not read have a line of their own, "3 open, not read this sweep", and are in no count; when every alert the row covers was kept, it reads "? open". A PR whose repository's pull requests were not fully read never gets the new dot.

Activity lists only what ran. Its heading carries a grey clock and the read window's length, "4m", with "Since you last looked, 13:10" on hover; with no seen time it reads "24h" and "The last 24 hours". A red or green result word is coloured while the row's icon stays grey.

## Forks

Forks is the fleet sheet, one row per fork, across the full centre width. Its columns are Fork, Upstream, Sync PR, Integration and Main, then Template, Release and Backlog. Forks with Today rows come first, then forks that hold something, then forks not fully read. Forks proven to hold nothing but a release PR come last. No row opens and nothing folds.

Upstream reads "0 behind" or its count; Main reads "✓ Passing" or a red "✕ Failing". Sync PR and Integration take the word of the fork's Today row:

| Weight | Words | Means |
|---|---|---|
| Solid red | ✕ Blocked, ✕ Failing | Nothing moves until someone acts: a row in Blocked, or a red sync or integration PR |
| Filled amber | Didn't start | A cascade that never started |
| Amber outline | Dispatch, Upgrade, Review, Approve | A routine step that waits on you; the word drops Overview's "to" |
| Blue | ◐ Running | Work in flight |

- Template reads "✓ Latest", or the short osdu-spi commit the fork is on with how far behind on hover. A rollout's step or a running sync shows its word instead.
- Release reads the version its open release PR would cut and the PR's age, "2.0.1 · 4d", or "Open" when nothing names a version, and a grey 0 with no release PR.
- Backlog shows each kind with its icon and count: Dependabot PRs and other PRs, then human-required issues as a light red outline, upstream sync issues and any other issue. An issue labelled both human-required and upstream-sync counts once, as human-required. A human-required issue holds the fork for ordering; other issues only sort it with the forks that hold something.
- A cell not read reads "?" with the triangle.
- A Sync PR, Integration, Release or Backlog cell with something open opens a card on hover, focus or click, the same card Overview uses, listing each PR with what it is and its age. A request a thread opened that no sweep has read yet is a dashed line on the Backlog card and a dashed count in the cell.
- The fork's name opens its [service page](spi-code-service-views.md). Fork names never break at a hyphen.

## The sidebar

At the top sit Today and Upstream, with a template rollout's row under Today while there is one: [Rollout](spi-code-rollout.md) with its count done. A thin rule follows, then one list of services, then Other threads, then the Settled list. Today and Upstream are never pins.

### Marks

A row's mark sits on its icon's top right and is the only number on the row. Every mark has its sentence on hover and in its accessible name. There is no mark before the first sweep.

- Today: its count, red when anything is blocked and amber otherwise; else the green check exactly when the page says "No action needed"; else the amber triangle on a partial read.
- Upstream: Queued's blocked count in red, else its to-do count in amber, else a clock when the next upstream sync is within two hours, else nothing.
- A service: Blocked and To do summed, red when any is blocked; else the triangle when anything was not read; else running; else the check.
- Maintenance and a lifecycle run show on the Environment cell and on Stack, not in the sidebar.

### Pins

A pin means a service always stays. There are no pins by default: services appear by pin or by thread.

- An unpinned service appears with its first unsettled thread and leaves when it has none. Its icon is dashed and its accessible name adds ", not pinned".
- Pinned services come first, in your order, then unpinned ones by latest activity.
- A service whose page is open in the centre has a row while it is open, a temporary one if it had none.
- Pin and unpin from the pin button on the service page or its Find result, or from the row's menu. Focus follows the row; if it leaves, focus goes to the next row, else to Today.
- Pinned services reorder by drag, or by ⌥⇧↑ and ⌥⇧↓ (Alt+Shift+Up and Down on Windows) on a focused row. Unpinned services cannot be dragged.

### Menus and keys

A row's right-click menu also opens with Shift+F10 or the context-menu key.

- A service: New thread in X, Open X, Pin or Unpin, then Open on GitHub and, when core read it, Open upstream on GitLab.
- Today: New All services thread, Open, then Open osdu-spi on GitHub and Open osdu-spi-stack on GitHub.
- Upstream: New thread on Upstream and Open.
- A thread: Open and Settle (⌘⇧S), with Settle offered while the thread is Open. A settled thread offers Reopen and Delete; a Can't be read thread offers Delete. Delete asks first and is unavailable while a job runs.

⌘⇧G (Ctrl+Shift+G on Windows) opens GitHub's Code page for the repository the open page is home to: a service, Template or Stack. On Overview, Forks, Releases and Security it does nothing.

The sidebar is a tree. Enter or a click opens a row's page; → unfolds and ← folds.

### Where a thread nests

Where a thread nests is a display rule. It never changes the thread's scope or what it may land.

- A service-scoped thread nests under its service, even when it began on Upstream.
- An All services, Template or Stack thread nests under Today, unless it began on Upstream, when it nests under Upstream. The thread records that once, as `startedOn: "upstream"`, which is never used for request ownership.
- A thread that cannot be read nests under Other threads, shown only while it holds one.
- A settled thread leaves its group for the Settled list at the foot, which shows its count.

A thread row's second line says where the thread stands, and there is none when it has nothing to say. Under Today a Template or Stack thread, and under Upstream any thread, starts that line with its scope.

- While a job runs the line leads with it, in the work colour: "Running spi test legal", or "Waiting on checks" for a wait. A command is named before a wait. Failed checks follow in the error colour: "Running spi test legal · 1 failed". The scope moves to the hover, which has the whole of it, so what runs is never the part cut off.
- With nothing running, failed checks on the thread's open request lead in the error colour: "PR #132 · 1 check failed". They come only from a complete GitHub read of the request's newest head, never from the sweep. With no such read the row says nothing of failures. GitHub's word for Open, Draft or Finished counts only from a read of that head too; otherwise the sweep's stands, or the thread's own record when no sweep has listed the request. What the thread read of its branch and request counts only while it is of that head too. With none of these the row names the request and says no state.

### Folding a group

Today, Upstream, each service and Other threads are groups. Clicking a group's row opens its page and unfolds it; clicking the open group's row again folds it. There is no chevron.

Folded, a group still shows each thread that is Waiting, Working, running a job, Failed or Can't be read, a Done or Stopped thread while it is unread, and the thread open in the centre or focused by the keyboard, so a thread cannot vanish when its turn finishes. It hides read Done and Stopped threads and new threads with no turn yet.

## Starting a thread

Every new-thread control is the GitHub Copilot mark: beside Find or ask, at the right end of a view's tab row, and in the right-click menus. A view's title row holds none, nor does a sidebar row.

- The sidebar's compose button and ⌘N open the scope picker. Its first row, All services, starts a thread with no service picked.
- The tab row's button follows the open tab: a Template thread on Template, a Stack thread on Stack, an All services thread on Overview, Forks, Releases and Security.
- The button is the mark alone at every width. Its scope's name is its tooltip and accessible name: "New thread in Stack", or "New All services thread".
- Where a view draws no tab row, Find or ask's Ask is the way in.

How a thread starts and what it may do is in [threads](spi-code-threads.md).

## Thread states

The word is "thread", never "chat". A sidebar thread row draws one mark at its right end, the first that applies, with its meaning on hover.

| Word | State | Mark on the row |
|---|---|---|
| Waiting | Waiting on you | amber !, "Needs approval" |
| Failed | Open, last turn failed | red ✕ |
| Working | Working | spinner |
| Running or Waiting on checks | A job runs between turns | its age; the second line says what runs |
| Done | Open, last turn completed | dot until read, then its age |
| Stopped | Open, last turn stopped or cancelled | dot until read, then its age |
| (none) | Open, no turn yet | its age |
| Can't be read | Can't be read | none; the row's title reads Can't be read |
| (none) | Settled | in the Settled list |

A finished turn of any outcome you have not seen is unread. A thread with no record of being seen counts as seen when it was created. A reopened thread shows its last outcome. An open thread idle for 7 days settles by itself, unless you reopened it by hand. A running job keeps its thread from settling.

## Narrow window

- The flow folds into a rail when its own width runs out: each lane ends in an arrow into a rail down the right edge, which turns along the bottom and lands on Main, then one arrow leads from Main to Environment.
- The tab row scrolls with a faded edge, and the selected tab stays in view.
- Overview's column headings hide. A row takes two lines: fork, headline and When, then Status under the fork and Open under the headline.
- The filter's scope and "Show all" move to a line of their own under the tabs.
